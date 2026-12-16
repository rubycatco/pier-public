/**
 * A Task made from a passage of a Doc while others change that Doc (T-897): the Doc's row is taken before any
 * conversation's lock, as every change to a Doc takes it, so neither waits for the other for good.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 8 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const ROUNDS = 10;

describe("a Task made from a Doc's line while the Doc is edited", () => {
  it("both land, one version after the other", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const content = "Split the work.\n\nShip it.\n\nTell everyone.\n";
      const doc = (await api.createDoc(workspace.owner, { title: `race-${round}`, content, home: `#${workspace.channelName}` })).body.doc;

      const [edited, made, second] = await Promise.all([
        api.editDoc(workspace.agent, doc.ref, { edits: [{ old_text: "Ship it.", new_text: "Ship it today." }] }),
        api.createTask(workspace.owner, { title: "Split", from_doc: { doc: doc.ref, quote: "Split the work." } }),
        api.createTask(workspace.agent, { title: "Tell", from_doc: { doc: doc.ref, quote: "Tell everyone." } }),
      ]);

      expect([edited.status, made.status, second.status]).toEqual([200, 201, 201]);
      expect([edited.body.doc.version, made.body.appended_to?.version, second.body.appended_to?.version].toSorted()).toEqual([2, 3, 4]);
      const final = (await api.doc(workspace.owner, doc.ref)).body;
      expect(final.content).toBe(`Split the work. (${made.body.task.ref})\n\nShip it today.\n\nTell everyone. (${second.body.task.ref})\n`);
    }
  });
});
