import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AlreadyBootstrappedError, bootstrapWorkspace, type BootstrapOptions } from "./bootstrap.ts";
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
