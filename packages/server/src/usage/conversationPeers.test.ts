import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ConversationPeersResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, emptyDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { freshByAgent, median, sizeOf } from "./conversationPeers.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 13, 8, minutes));

describe("the arithmetic", () => {
  it("takes the middle value, or the mean of the two middle ones", () => {
    expect([median([3, 1, 2]), median([4, 1, 3, 2]), median([5])]).toEqual([2, 2.5, 5]);
  });

  it("sizes a conversation by its chat messages", () => {
    expect([0, 10, 11, 50, 51].map(sizeOf)).toEqual(["small", "small", "medium", "medium", "large"]);
  });

  it("counts each agent's new sessions by what came before each, from the last turn of its Run before", () => {
    const since = at(0);
    const rows = [
      // Before the window: it only says when keel's last turn before ended.
      { agentHandle: "keel", sessionStart: "fresh", startedAt: new Date(since.getTime() - 60_000), lastTurnEndedAt: at(5), failed: false },
      { agentHandle: "keel", sessionStart: "fresh", startedAt: at(20), lastTurnEndedAt: at(30), failed: false },
      { agentHandle: "keel", sessionStart: "resumed", startedAt: at(40), lastTurnEndedAt: at(50), failed: false },
      // 150 minutes after the last turn, though the Run itself may have stopped only an hour after it.
      { agentHandle: "keel", sessionStart: "fresh", startedAt: at(200), lastTurnEndedAt: null, failed: false },
      { agentHandle: "keel", sessionStart: "fresh", startedAt: at(210), lastTurnEndedAt: at(215), failed: false },
      { agentHandle: "keel", sessionStart: "fresh_cold", startedAt: at(220), lastTurnEndedAt: at(225), failed: false },
      { agentHandle: "marlow", sessionStart: "fresh", startedAt: at(21), lastTurnEndedAt: null, failed: false },
      // Begun anew because the turns before it failed, which no one could have saved by sending messages together.
      { agentHandle: "wren", sessionStart: "resumed", startedAt: at(10), lastTurnEndedAt: at(11), failed: true },
      { agentHandle: "wren", sessionStart: "fresh", startedAt: at(12), lastTurnEndedAt: at(13), failed: true },
      { agentHandle: "wren", sessionStart: "fresh", startedAt: at(14), lastTurnEndedAt: at(15), failed: false },
    ];
    expect(freshByAgent(rows, since)).toEqual([
      { agent_handle: "keel", fresh_starts: 4, first: 0, within_hour: 1, later: 2, unknown: 1 },
      { agent_handle: "wren", fresh_starts: 2, first: 0, within_hour: 0, later: 0, unknown: 2 },
      { agent_handle: "marlow", fresh_starts: 1, first: 1, within_hour: 0, later: 0, unknown: 0 },
    ]);
  });
});

let database: Database;
let workspace: Workspace;
let api: ApiClient;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});

async function workroom(title: string): Promise<string> {
  const created = await api.createTask(workspace.owner, { title, home: `#${workspace.channelName}` });
  expect(created.status).toBe(201);
  return created.body.task.workroom_conversation_id;
}

const runIn = (conversationId: string, values: Parameters<typeof startRun>[2] = {}) =>
  database.db.transaction((tx) => startRun(tx, workspace, { status: "stopped", targetConversationId: conversationId, inputNewTokens: 1_000, outputTokens: 0, lastTurnEndedAt: new Date(), ...values }));

const peersOf = async (conversationId: string, caller = workspace.owner) => {
  const result = await api.call<ConversationPeersResponse>(caller.token, "GET", `/api/conversations/${conversationId}/usage/peers`);
  expect(result.status).toBe(200);
  return result.body;
};

describe("a conversation against its peers", () => {
  it("compares with Tasks of its size over the window, itself left out, and gives no medians with too few", async () => {
    const mine = await workroom("Mine");
    for (let fresh = 0; fresh < 6; fresh += 1) await runIn(mine, { sessionStart: "fresh", inputNewTokens: 10_000 });
    const peers = [];
    for (let n = 0; n < 4; n += 1) {
      const room = await workroom(`Peer ${n}`);
      peers.push(room);
      await runIn(room, { sessionStart: "fresh" });
      await runIn(room, { sessionStart: "resumed" });
    }
    // Too old to count.
    await runIn(peers[0] ?? "", { sessionStart: "fresh", startedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000) });

    const four = await peersOf(mine);
    expect([four.kind, four.size, four.peers, four.medians]).toEqual(["task", "small", 4, null]);
    expect(four.current).toMatchObject({ runs: 6, tokens: 60_000, fresh_starts: 6 });
    expect(four.fresh_by_agent).toEqual([{ agent_handle: workspace.agent.handle, fresh_starts: 6, first: 1, within_hour: 5, later: 0, unknown: 0 }]);

    const fifth = await workroom("Peer 4");
    await runIn(fifth, { sessionStart: "fresh", inputNewTokens: 3_000 });
    const five = await peersOf(mine);
    expect(five.peers).toBe(5);
    expect(five.medians).toEqual({ messages: 0, runs: 2, tokens: 2_000, fresh_starts: 1 });
  });

  it("is not found by those who cannot see the conversation", async () => {
    const secret = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));
    const stranger = await database.db.transaction((tx) => createActor(tx, "human"));
    const result = await api.call(stranger.token, "GET", `/api/conversations/${secret.id}/usage/peers`);
    expect(result.status).toBe(404);
  });
});
