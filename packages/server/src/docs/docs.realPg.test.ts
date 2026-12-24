import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { createActor, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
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

describe("edits to one Doc at the same moment", () => {
  it("each land on the version the other left: none is lost and versions follow one another", async () => {
    const third = await database.db.transaction((tx) => createActor(tx, "human"));
    const writers = [workspace.owner, workspace.agent, third];
    for (let round = 0; round < ROUNDS; round += 1) {
      const content = "first\n\nsecond\n\nthird\n";
      const doc = (await api.createDoc(workspace.owner, { title: "race", content })).body.doc;

      const answers = await Promise.all(
        ["first", "second", "third"].map((word, index) =>
          api.editDoc(writers[index] ?? workspace.owner, doc.ref, { edits: [{ old_text: word, new_text: word.toUpperCase() }] }),
        ),
      );

      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
      expect(answers.map((answer) => answer.body.doc.version).toSorted()).toEqual([2, 3, 4]);
      const final = (await api.doc(workspace.owner, doc.ref)).body;
      expect(final.content).toBe("FIRST\n\nSECOND\n\nTHIRD\n");
      expect(final.blocks.map((block) => block.author)).toEqual(writers.map((writer) => writer.handle));
    }
  });

  it("serializes foreground DocPage read confirmation with concurrent edits so an unseen version never clears", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const doc = (await api.createDoc(workspace.owner, { title: `read-race-${round}`, content: "v1\n" })).body.doc;
      await api.editDoc(workspace.agent, doc.ref, { edits: [{ old_text: "v1", new_text: "v2" }] });

      const [confirmed, edited] = await Promise.all([
        api.markDocRead(workspace.owner, doc.ref, { version: 2, status: "working", comment_seq: 0 }),
        api.editDoc(workspace.agent, doc.ref, { edits: [{ old_text: "v2", new_text: "v3" }] }),
      ]);

      expect([confirmed.status, edited.status]).toEqual([200, 200]);
      const entry = (await api.inbox(workspace.owner)).body.entries.find((e) => e.conversation.target === doc.ref);
      expect(entry?.unread).toBe(1);
    }
  });

  it("reads status lines via VALUES join on real Postgres, caches by version, and serves pinned=true without status_line", async () => {
    const withLine = (await api.createDoc(workspace.owner, { title: "Real PG status", content: "# Title\n\n> 状态：v1\n" })).body.doc;
    const withoutLine = (await api.createDoc(workspace.owner, { title: "Real PG plain", content: "No status line.\n" })).body.doc;
    expect((await api.pin(workspace.owner, withLine.ref, true)).status).toBe(200);

    const listed = (await api.docs(workspace.owner)).body.docs;
    expect(listed.find((d) => d.id === withLine.id)?.status_line).toBe("状态：v1");
    expect(listed.find((d) => d.id === withoutLine.id)?.status_line).toBeNull();

    // Editing updates status_line on the next read; pinned=true omits status_line.
    expect((await api.editDoc(workspace.owner, withLine.ref, { edits: [{ old_text: "v1", new_text: "v2" }] })).status).toBe(200);
    const afterEdit = (await api.docs(workspace.owner)).body.docs;
    expect(afterEdit.find((d) => d.id === withLine.id)?.status_line).toBe("状态：v2");

    const pinned = (await api.docs(workspace.owner, "?pinned=true")).body.docs;
    const pinnedDoc = pinned.find((d) => d.id === withLine.id);
    expect(pinnedDoc).toBeDefined();
    expect("status_line" in pinnedDoc!).toBe(false);
    expect(pinned.some((d) => d.id === withoutLine.id)).toBe(false);
  });
});
