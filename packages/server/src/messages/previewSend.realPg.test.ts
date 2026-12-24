import { afterAll, beforeAll, expect, it } from "vitest";

import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { describePreviewSend } from "./previewSend.scenarios.ts";

describePreviewSend("on a real Postgres server", async () => {
  const server = await createRealPgDatabase();
  return { database: server.connect({ maxConnections: 8 }), close: () => server.drop() };
});

let server: RealPgDatabase;
beforeAll(async () => { server = await createRealPgDatabase(); });
afterAll(async () => { await server.drop(); });

// T-1748: the preview used to be a send, and waited its turn among them; whoever wrote waited for it in turn.
it("answers while the conversation is being written in, and leaves who writes there alone", async () => {
  const { db } = server.connect();
  const api = apiClient(createApp({ db, isDraining: () => false }));
  const world = await db.transaction(seedWorkspace);
  const topic = (await api.send(world.owner, `#${world.channelName}`, "A topic")).body.message;
  await db.transaction(async (tx) => {
    await lockConversationsInOrder(tx, [world.channelId]);
    await tx.update(conversations).set({ lastSeq: topic.conv_seq + 1 });
    for (const target of [`#${world.channelName}`, `#${world.channelName}:${topic.conv_seq}`, `@${world.agent.handle}`]) {
      const previewed = await api.previewSend(world.owner, target, `@${world.agent.handle} have a look`);
      expect(previewed.status).toBe(200);
      expect(previewed.body.recipients.map((recipient) => recipient.actor_id)).toEqual([world.agentId]);
    }
  });
});
