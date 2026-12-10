import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase;
let database: Database;
let app: ReturnType<typeof createApp>;
let api: ApiClient;
let workspace: Workspace;

beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 8 });
  app = createApp({ db: database.db, isDraining: () => false });
  api = apiClient(app);
  workspace = await database.db.transaction(seedWorkspace);
});

afterAll(async () => {
  await server.drop();
});

describe("concurrent public preview edits and approvals on real Postgres", () => {
  it("never mixes a concurrent draft edit into an owner's approval", async () => {
    const ownerWeb = await api.webLogin(workspace.owner);
    for (let round = 0; round < 10; round += 1) {
      const doc = (await api.createDoc(workspace.owner, { title: `Race ${round}`, content: "Original safe text" })).body.doc;
      const draft1 = (
        await api.saveDocPublicationDraft(workspace.owner, doc.ref, {
          title: `Approved Title ${round}`,
          content: `APPROVED_MARKER_${round}`,
          expected_revision: 0,
        })
      ).body.draft!;

      const [publishRes, editRes] = await Promise.all([
        api.publishDocPreview(ownerWeb, doc.ref, {
          draft_revision: draft1.revision,
          content_sha256: draft1.content_sha256,
          approval_nonce: draft1.approval_nonce,
        }),
        api.saveDocPublicationDraft(workspace.agent, doc.ref, {
          title: `Unreviewed Edit ${round}`,
          content: `UNREVIEWED_SNEAK_IN_${round}`,
          expected_revision: draft1.revision,
        }),
      ]);

      expect(editRes.status).toBe(200);
      if (publishRes.status === 201) {
        // Publish won the lock first: the live artifact MUST hold ONLY the reviewed text, never the concurrent edit.
        const path = publishRes.body.public_link!.path!;
        const html = await (await app.request(path)).text();
        expect(html).toContain(`APPROVED_MARKER_${round}`);
        expect(html).not.toContain(`UNREVIEWED_SNEAK_IN_${round}`);
      } else {
        // Edit won the lock first: publish MUST be refused with 409 PUBLICATION_DRAFT_CHANGED.
        expect([publishRes.status, publishRes.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
        const state = (await api.docPublication(ownerWeb, doc.ref)).body;
        expect(state.public_link).toBeNull();
      }
    }
  });

  it("serializes concurrent publish and revoke cleanly without violating the single active link invariant", async () => {
    const ownerWeb = await api.webLogin(workspace.owner);
    const doc = (await api.createDoc(workspace.owner, { title: "Revoke Race", content: "Hello" })).body.doc;
    const draft1 = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, { title: "Revoke Race", content: "Edition 1", expected_revision: 0 })
    ).body.draft!;
    const initial = await api.publishDocPreview(ownerWeb, doc.ref, {
      draft_revision: draft1.revision,
      content_sha256: draft1.content_sha256,
      approval_nonce: draft1.approval_nonce,
    });
    expect(initial.status).toBe(201);
    const oldPath = initial.body.public_link!.path!;

    const draft2 = (
      await api.saveDocPublicationDraft(workspace.owner, doc.ref, { title: "Revoke Race", content: "Edition 2", expected_revision: draft1.revision })
    ).body.draft!;

    const [updateRes, revokeRes] = await Promise.all([
      api.publishDocPreview(ownerWeb, doc.ref, {
        draft_revision: draft2.revision,
        content_sha256: draft2.content_sha256,
        approval_nonce: draft2.approval_nonce,
      }),
      api.revokeDocPublicLink(ownerWeb, doc.ref),
    ]);

    expect(revokeRes.status).toBe(200);
    // Whether publish landed first (200, then torn down by revoke) or revoke landed first
    // (rotating approval_nonce so the in-flight publish fails with 409), revocation ALWAYS wins.
    if (updateRes.status === 200) {
      expect(updateRes.body.public_link?.path).toBe(oldPath);
    } else {
      expect([updateRes.status, updateRes.error?.code]).toEqual([409, "PUBLICATION_DRAFT_CHANGED"]);
    }

    const finalState = (await api.docPublication(ownerWeb, doc.ref)).body;
    expect(finalState.public_link).toBeNull();
    expect((await app.request(oldPath)).status).toBe(404);
  });
});
