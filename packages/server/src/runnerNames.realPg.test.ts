import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRunner, serverCommand, updateRunner, type RunnerLiveness } from "./admin.ts";
import type { Database } from "./db/client.ts";
import { runners } from "./db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "./db/testing.ts";

let server: RealPgDatabase;
let database: Database;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const liveness: RunnerLiveness = { isOnline: () => false, acceptsWork: () => true, resetsInFlight: () => 0 };
const ownerActor = () => ({ id: workspace.ownerId, handle: workspace.owner.handle, kind: "human" as const, role: "owner" as const });

describe("runner names on real PostgreSQL (T-162)", () => {
  it("gives a name to one runner only when a rename meets a new runner taking it", async () => {
    const name = `twin-${workspace.owner.handle}`.slice(0, 32);
    let created!: () => void;
    const holding = new Promise<void>((resolve) => {
      created = resolve;
    });
    let commit!: () => void;
    const released = new Promise<void>((resolve) => {
      commit = resolve;
    });
    // A pairing adds a runner with the name and has not committed yet when an owner renames another runner to it.
    const adding = database.db.transaction(async (tx) => {
      await createRunner(tx, serverCommand, { name });
      created();
      await released;
    });
    await holding;
    const renaming = updateRunner(database.db, ownerActor(), workspace.runnerId, { name }, liveness);
    // The rename waits for the name's lock while the runner is being added; it would have seen no runner named so otherwise.
    const early = await Promise.race([renaming.then(() => "renamed", () => "refused"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 200))]);
    expect(early).toBe("waiting");
    commit();
    await adding;
    await expect(renaming).rejects.toThrow(`There is a runner named "${name}" already.`);

    const named = await database.db.select({ id: runners.id }).from(runners).where(eq(runners.name, name));
    expect(named).toHaveLength(1);
  });
});
