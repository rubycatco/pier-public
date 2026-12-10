import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { BackgroundProcessDto, BackgroundProcessesResponse, ServerFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient } from "../http/testing.ts";
import { createBackgroundRegistry } from "./backgroundRegistry.ts";

let database: Database;
beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});

const processOf = (id: string, name: string): BackgroundProcessDto => ({
  id,
  name,
  agent_handle: "keel",
  command: ["pnpm", "dev"],
  cwd: "/work",
  pid: 4242,
  started_at: "2026-12-05T12:00:00.000Z",
  log_path: `/home/me/.pier/bg/keel/${name}.log`,
});

describe("background processes on the server", () => {
  it("are listed to whoever manages their machine, and stopped by asking that machine's daemon", async () => {
    const mine = await database.db.transaction(seedWorkspace);
    const theirs = await database.db.transaction(seedWorkspace);
    const member = await database.db.transaction((tx) => createActor(tx, "human"));
    const sent: [string, ServerFrame][] = [];
    const connected = new Set([mine.runnerId, theirs.runnerId]);
    const registry = createBackgroundRegistry({
      db: database.db,
      send: (runnerId, frame) => {
        if (!connected.has(runnerId)) return false;
        sent.push([runnerId, frame]);
        return true;
      },
    });
    const api = apiClient(createApp({ db: database.db, isDraining: () => false, background: registry }));
    registry.reported(mine.runnerId, [processOf("p1", "web")]);
    registry.reported(theirs.runnerId, [processOf("p2", "db")]);
    const list = async (token: string) => (await api.call<BackgroundProcessesResponse>(token, "GET", "/api/background")).body.processes;
    const stop = (token: string, id: string) => api.call(token, "POST", `/api/background/${id}/stop`, { body: {} });

    // Both seeded owners are workspace owners; a plain member manages no machine.
    expect((await list(mine.owner.token)).map((entry) => entry.id).toSorted()).toEqual(["p1", "p2"]);
    expect(await list(member.token)).toEqual([]);
    expect((await api.call(mine.agent.token, "GET", "/api/background")).error?.code).toBe("FORBIDDEN");

    expect((await stop(member.token, "p1")).error?.code).toBe("BACKGROUND_NOT_FOUND");
    expect((await stop(mine.owner.token, "p1")).status).toBe(200);
    expect(sent).toEqual([[mine.runnerId, { type: "bg:stop", id: "p1" }]]);

    // A machine whose daemon is gone has nothing to show or stop.
    connected.delete(theirs.runnerId);
    registry.disconnected(theirs.runnerId);
    expect((await list(mine.owner.token)).map((entry) => entry.id)).toEqual(["p1"]);
    expect((await stop(mine.owner.token, "p2")).error?.code).toBe("BACKGROUND_NOT_FOUND");
  });
});
