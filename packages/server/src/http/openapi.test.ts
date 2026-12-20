import { readFileSync } from "node:fs";

import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";

import { startWebSession } from "../auth/webSessions.ts";
import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import type { RuntimeRelease } from "../release.ts";
import { createApp } from "./app.ts";
import { openApiDocument } from "./openapi.ts";
import { listen } from "./testing.ts";

interface Operation {
  operationId: string;
  responses: Record<string, { content: { "application/json": { schema: { $ref: string } } } }>;
}
const file = readFileSync(new URL("../../../../docs/openapi-v1.json", import.meta.url), "utf8");
const contract = JSON.parse(file) as {
  components: { schemas: Record<string, object> };
  paths: Record<string, Record<string, Operation>>;
};

const endpoints = Object.entries(contract.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({ path, method: method.toUpperCase(), ...operation })),
);

const ajv = new Ajv2020({ formats: { uuid: fullFormats.uuid, "date-time": fullFormats["date-time"] } });
ajv.addKeyword("components").addSchema({ components: contract.components }, "urn:pier:v1");

const current = "f".repeat(40);
const previous = "a".repeat(40);
const release: RuntimeRelease = {
  build: { commit: current, version: "0.0.0-" + current, built_at: "2026-12-07T10:00:00.000Z" },
  previous_commit: previous, added_pr_count: 3, checkpoints: { [previous]: 1 },
  pull_requests: [
    { number: 10, commit: previous, notes: Array.from({ length: 51 }, (_, i) => ({ text: "Older note " + i })) },
    { number: 11, commit: "b".repeat(40), notes: [{ text: "Open the sidebar." }, { text: "Read task state.", audience: "agent" }] },
    { number: 12, commit: "c".repeat(40), notes: [] },
    { number: 13, commit: current, notes: [{ text: "See the current version.", audience: "agent" }] },
  ],
};
let db: Database;
let server: Awaited<ReturnType<typeof listen>>;
beforeAll(async () => {
  db = await createPgliteDatabase();
  const app = createApp({ db: db.db, isDraining: () => false });
  // The proxy serves Pier beneath /pier/ and strips that prefix before forwarding.
  const deployed = createApp({ db: db.db, isDraining: () => false, release });
  const partial = createApp({ db: db.db, isDraining: () => false, release: { ...release, build: { commit: current } } });
  server = await listen(new Hono().mount("/pier", deployed.fetch).mount("/partial", partial.fetch).mount("/source", app.fetch));
});
afterAll(async () => {
  await server?.close();
  await db?.close();
});

async function call(
  operationId: string, expectedStatus: number,
  options: { prefix?: string; token?: string; headers?: Record<string, string>; target?: string; query?: string; body?: unknown } = {},
) {
  const endpoint = endpoints.find((entry) => entry.operationId === operationId);
  if (!endpoint) throw new Error("Missing operation " + operationId);
  const path = endpoint.path.slice(1).replace("{target}", encodeURIComponent(options.target ?? ""));
  const url = new URL(path + (options.query ?? ""), server.url + (options.prefix ?? "/pier/"));
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", "Bearer " + options.token);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await fetch(url, { method: endpoint.method, headers, body: JSON.stringify(options.body) ?? null });
  expect(res.status, endpoint.method + " " + url.pathname).toBe(expectedStatus);
  expect(res.headers.get("content-type")).toContain("application/json");
  const body: unknown = await res.json();
  const ref = endpoint.responses[res.status]?.content["application/json"].schema.$ref;
  if (!ref) throw new Error("Undocumented HTTP status " + res.status + " for " + operationId);
  const validate = ajv.getSchema("urn:pier:v1" + ref);
  if (!validate) throw new Error("Missing schema " + ref);
  expect(validate(body), ajv.errorsText(validate.errors)).toBe(true);
  return body;
}

it("keeps the committed OpenAPI document in sync with the routes and schemas", () => {
  expect(file, "Regenerate with pnpm api:generate.").toBe(JSON.stringify(openApiDocument(), null, 2) + "\n");
});

it("serves anonymous discovery beneath an instance prefix and requires credentials for identity", async () => {
  const legacy = { product: "pier", api_majors: [1], capabilities: [] };
  expect(await call("discoverVersion", 200, { prefix: "/source/" })).toEqual(legacy);
  expect(await call("discoverVersion", 200, { prefix: "/partial/" })).toEqual({ ...legacy, commit: current });
  expect(await call("discoverVersion", 200)).toEqual({ ...legacy, ...release.build });
  expect(await call("getMe", 401)).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  const { owner } = await db.db.transaction(seedWorkspace);
  const identity = { actor: { id: owner.id } };
  expect(await call("getMe", 200, { token: owner.token })).toMatchObject(identity);
  const { cookie, key } = await db.db.transaction((tx) => startWebSession(tx, owner.id));
  const web = { cookie: "pier_session=" + cookie, "x-pier-session-key": key };
  expect(await call("getMe", 200, { headers: web })).toMatchObject(identity);
  await call("getMe", 401, { headers: { cookie: web.cookie } });
  await call("getMe", 401, { headers: { "x-pier-session-key": key } });
});

it("validates self-service avatar_seed updates on PATCH /api/me against the committed contract", async () => {
  await call("updateMe", 401, { body: { avatar_seed: "cove-1234" } });
  const { owner, agent } = await db.db.transaction(seedWorkspace);
  expect(await call("updateMe", 200, { token: owner.token, body: { avatar_seed: "cove-1234" } })).toMatchObject({
    actor: { id: owner.id, avatar_seed: "cove-1234" },
  });
  expect(await call("getMe", 200, { token: owner.token })).toMatchObject({
    actor: { id: owner.id, avatar_seed: "cove-1234" },
  });
  expect(await call("updateMe", 200, { token: owner.token, body: { avatar_seed: null } })).toMatchObject({
    actor: { id: owner.id, avatar_seed: null },
  });
  await call("updateMe", 400, { token: owner.token, body: { avatar_seed: "" } });
  await call("updateMe", 403, { token: agent.token, body: { avatar_seed: "cove-1234" } });
});

it("validates real message pages, inbox entries, read cursors, sends, replays and errors against the committed contract", async () => {
  const { owner, agent, channelName } = await db.db.transaction(seedWorkspace);
  const channel = "#" + channelName;
  const sender = { token: owner.token, target: "@" + agent.handle };
  const reader = { token: agent.token, target: "@" + owner.handle };
  const send = { ...sender, body: { content: "Have a look.", idempotency_key: "draft-1" } };
  const created = await call("sendMessage", 201, send);
  expect(created).toMatchObject({ replayed: false, message: { conv_seq: 1, receipts: [{ state: "pending" }] } });
  expect(created).not.toHaveProperty("message.receipts.0.at");
  expect(created).not.toHaveProperty("not_woken");
  expect(await call("sendMessage", 200, send)).toMatchObject({ replayed: true, message: { conv_seq: 1 } });
  await call("sendMessage", 201, { token: agent.token, target: channel, body: { content: "## **Contract** check" } });
  await call("sendMessage", 201, { token: owner.token, target: channel + ":1", body: { content: "Thread reply." } });
  expect(await call("getInbox", 200, reader)).toMatchObject({
    entries: [
      { conversation: { kind: "thread", target: channel + ":1" }, unread: 1, topic: "Contract check" },
      { conversation: { name: null }, unread: 1 },
    ],
    threads: { unread: 1, unread_capped: false, mentioned: false },
  });
  const activityPage = (await call("getInbox", 200, { ...reader, query: "?include_read=true&limit=1" })) as {
    entries: { conversation: { target: string }; last_activity_at?: string }[];
    next_before: string | null;
  };
  expect(activityPage.entries).toHaveLength(1);
  expect(activityPage.entries[0]?.last_activity_at).toBeDefined();
  const docOnlyInbox = (await call("getInbox", 200, { ...reader, query: "?kind=doc" })) as {
    entries: unknown[];
  };
  expect(docOnlyInbox.entries).toEqual([]);
  await call("getInbox", 400, { ...reader, query: "?before=invalid" });
  await call("getInbox", 400, { ...reader, query: "?include_read=true&before=invalid" });
  await call("getInbox", 400, { ...reader, query: "?include_read=true&kind=doc" });
  // The Threads page's All (T-1241): threads only, read ones too.
  expect(await call("getInbox", 200, { ...reader, query: "?include_read=true&kind=thread" })).toMatchObject({
    entries: [{ conversation: { kind: "thread", target: channel + ":1" } }],
    next_before: null,
  });
  expect(await call("listMessages", 200, { token: owner.token, target: channel, query: "?after=0&peek=true&limit=1" })).toMatchObject({
    messages: [{ conv_seq: 1, thread_replies: 1, thread_chat_replies: 1 }],
  });
  expect(await call("listMessages", 200, { ...reader, query: "?after=0&peek=true&limit=1" })).toMatchObject({
    conversation: { name: null }, messages: [{ conv_seq: 1 }], last_seq: 1, last_read_seq: 0,
  });
  expect(await call("sendMessage", 409, { ...reader, body: { content: "Reply" } })).toMatchObject({
    error: { code: "UNSEEN_MESSAGES" }, unseen: [{ conv_seq: 1 }], unseen_truncated: false, seen_up_to_seq: 0,
  });
  expect(await call("markRead", 403, { ...reader, body: { up_to_seq: 1 } })).toMatchObject({ error: { code: "FORBIDDEN" } });
  expect(await call("markRead", 200, { ...sender, body: { up_to_seq: 1 } })).toEqual({ last_read_seq: 1 });
  expect(await call("listMessages", 400, { ...sender, query: "?before=2&after=0" })).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  expect(await call("listMessages", 404, { ...sender, target: "#missing" })).toMatchObject({ error: { code: "CONVERSATION_NOT_FOUND" } });
});

it("serves the deployed changelog through the same authenticated instance prefix", async () => {
  await call("getChangelog", 401);
  const { owner, agent } = await db.db.transaction(seedWorkspace);
  const { cookie, key } = await db.db.transaction((tx) => startWebSession(tx, owner.id));
  const web = { headers: { cookie: "pier_session=" + cookie, "x-pier-session-key": key } };
  const actor = { token: agent.token };
  const latest = { pr: 13, text: "See the current version.", audience: "agent" };
  const older = { pr: 11, text: "Read task state.", audience: "agent" };
  expect(await call("getChangelog", 200, { ...web, query: "?since=" + previous })).toEqual({
    commit: current, continuous: true, entries: [latest, { pr: 11, text: "Open the sidebar." }, older],
  });
  expect(await call("getChangelog", 200, { ...actor, query: "?since=" + previous + "&audience=agent" })).toEqual({
    commit: current, continuous: true, entries: [latest, older],
  });
  expect(await call("getChangelog", 200, { ...actor, query: "?since=" + current })).toEqual({
    commit: current, continuous: true, entries: [],
  });
  for (const query of ["", "?since=unknown"]) {
    const page = await call("getChangelog", 200, { ...actor, query });
    expect(page).toMatchObject({ commit: current, continuous: false, entries: expect.any(Array) });
    expect((page as { entries: unknown[] }).entries).toHaveLength(50);
  }
  expect(await call("getChangelog", 200, { ...actor, prefix: "/source/" })).toEqual({ continuous: false, entries: [] });
  await call("getChangelog", 400, { ...actor, query: "?audience=other" });
});
