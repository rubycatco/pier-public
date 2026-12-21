import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PairingClaimResponse, PairingStartResponse } from "@pier/shared/protocol";

import { createAgent, serverCommand } from "./admin.ts";
import { AlreadyBootstrappedError, bootstrapOwner, bootstrapWorkspace, type BootstrapOptions } from "./bootstrap.ts";
import { actors, runners } from "./db/schema.ts";
import type { Database } from "./db/client.ts";
import { createPgliteDatabase } from "./db/testing.ts";
import { InvalidRequestError } from "./errors.ts";
import { createApp } from "./http/app.ts";
import { apiClient } from "./http/testing.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

const options: BootstrapOptions = { ownerHandle: "marlow", agentHandle: "keel", agentRuntime: "claude" };
const bootstrap = (overrides: Partial<BootstrapOptions> = {}) =>
  database.db.transaction((tx) => bootstrapWorkspace(tx, { ...options, ...overrides }));

// One empty database, bootstrapped once: the tests run in order.
describe("bootstrapWorkspace", () => {
  it("refuses handles nobody could mention, and leaves the database empty", async () => {
    await expect(bootstrap({ ownerHandle: "Ann Tam" })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(bootstrap({ agentHandle: options.ownerHandle })).rejects.toBeInstanceOf(InvalidRequestError);
    // `@all` mentions everyone in a channel (T-402).
    await expect(bootstrap({ agentHandle: "all" })).rejects.toThrow("@all mentions everyone in a channel");
  });

  it("leaves the owner able to talk to the agent in #general with the token it returns", async () => {
    const result = await bootstrap();
    const api = apiClient(createApp({ db: database.db, isDraining: () => false }));

    const sent = await api.send(result.owner, "#general", "@keel are you there?");

    expect(sent.status).toBe(201);
    expect(sent.body.message.mentions).toHaveLength(1);
    expect(result.runner.token).not.toBe(result.owner.token);
  });

  it("runs only once", async () => {
    await expect(bootstrap({ ownerHandle: "someone-else", agentHandle: "another" })).rejects.toBeInstanceOf(
      AlreadyBootstrappedError,
    );
  });
});

// A second empty database: the owner alone, who adds computers and agents in the web page.
describe("bootstrapOwner", () => {
  let empty: Database;
  beforeAll(async () => {
    empty = await createPgliteDatabase();
  });
  afterAll(async () => {
    await empty.close();
  });

  it("sets up the owner and #general, with no computer and no agent, and runs only once", async () => {
    await expect(empty.db.transaction((tx) => bootstrapOwner(tx, "Ann Tam"))).rejects.toBeInstanceOf(InvalidRequestError);
    const result = await empty.db.transaction((tx) => bootstrapOwner(tx, "marlow"));
    const api = apiClient(createApp({ db: empty.db, isDraining: () => false }));

    const sent = await api.send(result.owner, "#general", "hello");
    expect(sent.status).toBe(201);
    expect(result).toEqual({ owner: { handle: "marlow", token: expect.any(String) }, channel: { name: "general" } });
    expect(await empty.db.select().from(runners)).toEqual([]);
    expect((await empty.db.select({ kind: actors.kind }).from(actors)).map((actor) => actor.kind)).toEqual(["human"]);
    await expect(empty.db.transaction((tx) => bootstrapOwner(tx, "another"))).rejects.toBeInstanceOf(AlreadyBootstrappedError);
    await expect(empty.db.transaction((tx) => bootstrapWorkspace(tx, options))).rejects.toBeInstanceOf(AlreadyBootstrappedError);

    // The first computer is added as any other is (Computers, Add a computer), and the first agent then works on it.
    await expect(empty.db.transaction((tx) => createAgent(tx, serverCommand, { handle: "keel", runtime: "claude" }))).rejects.toThrow(
      "There is no computer yet. Add one in the web page under Computers, Add a computer",
    );
    const started = await api.call<PairingStartResponse>(undefined, "POST", "/pair/start", { body: { machine: "marlow-air" } });
    const approved = await api.call(result.owner.token, "POST", `/api/pairings/${encodeURIComponent(started.body.code)}/approve`, {
      body: { name: "air" },
    });
    expect(approved.status).toBe(200);
    const claimed = await api.call<PairingClaimResponse>(undefined, "POST", "/pair/claim", {
      body: { pairing_id: started.body.pairing_id, secret: started.body.secret },
    });
    expect(claimed.body).toMatchObject({ status: "approved", runner_name: "air" });
    const agent = await empty.db.transaction((tx) => createAgent(tx, serverCommand, { handle: "keel", runtime: "claude" }));
    expect(agent).toMatchObject({ handle: "keel", runner: "air", channels: ["general"] });
  });
});
