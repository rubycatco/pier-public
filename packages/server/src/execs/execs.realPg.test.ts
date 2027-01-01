/** Two things that happen to a call of `pier exec` at the same moment, on real PostgreSQL: whichever is first counts, and it ends once. */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EXEC_LIMITS } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { panelRuns, panels } from "../db/schema.ts";
import { createRealPgDatabase, type RealPgDatabase } from "../db/testing.ts";
import { CLAUDE, CODEX, execWorld, GROK, type ExecWorld } from "./execsTesting.ts";
import { madePictureId } from "./madePictures.ts";
import { trySettleExec } from "./settleExec.ts";

const ROUNDS = 8;

let server: RealPgDatabase;
let database: Database;
let world: ExecWorld;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
});
afterAll(() => server.drop());
beforeEach(async () => {
  world = await execWorld(database.db);
});
afterEach(() => world.close());

const statusOf = async (id: string) => (await database.db.select({ status: panels.status }).from(panels).where(eq(panels.id, id)))[0]?.status;
const bodiesOf = async (id: string) => (await database.db.select({ body: panelRuns.body }).from(panelRuns).where(eq(panelRuns.panelId, id)).orderBy(panelRuns.ordinal)).map(({ body }) => body);
const cards = async (room: string) => (await world.said(room)).filter(({ content }) => content.startsWith("TL;DR"));

/** Hands over a picture as the daemon there does. */
const handOver = async (id: string): Promise<number> => {
  const body = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return (await world.fetch(`/api/runner/execs/${id}/made/1?name=fox.png`, { method: "PUT", headers: { authorization: `Bearer ${world.workspace.runnerToken}` }, body })).status;
};

describe("a call, when two things reach it at once", () => {
  it("has the picture that was kept as its report came in, and no other is kept", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one race after the other.
      await (async () => {
        const { caller } = await world.atWork();
        const { exec } = (await world.call(caller)).body;
        const { panel_run_id: id } = world.of(CLAUDE);
        const [status] = await Promise.all([handOver(id), world.answer({ panel_run_id: id }, { output: "A fox." })]);
        expect([204, 404, 409]).toContain(status);
        expect((await bodiesOf(exec.id))[0]?.includes(madePictureId(id, 1))).toBe(status === 204);
      })();
    }
  });

  it("is asked for a picture again while something else changes its run", async () => {
    const { caller } = await world.atWork();
    await world.call(caller);
    const { panel_run_id: id } = world.of(CLAUDE);
    await database.db.transaction(async (tx) => {
      await tx.update(panelRuns).set({ activitySummary: "Drawing" }).where(eq(panelRuns.id, id));
      expect(await handOver(id)).toBe(409);
    });
    expect(await handOver(id)).toBe(204);
  });

  it("ends once: with the last reports, or as its time is up", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one race after the other.
      await (async () => {
        const { caller, room } = await world.atWork();
        const { exec } = (await world.call(caller, { names: [CLAUDE, CODEX, GROK] })).body;
        world.later(EXEC_LIMITS.runMs + EXEC_LIMITS.settleGraceMs + 1);
        const settle = () => trySettleExec(database.db, exec.id, { forceTimeout: true, wakeDepthLimit: 4, now: world.at.now });
        await Promise.all([...[CLAUDE, CODEX, GROK].map((name) => world.answer(world.of(name), { output: `By ${name}.` })), settle(), settle(), world.panels.sweep()]);
        expect(await cards(room)).toHaveLength(1);
        expect(await world.woken(room)).toEqual([world.workspace.agentId]);
        // Late or not, every report is kept.
        expect(await bodiesOf(exec.id)).toEqual([CLAUDE, CODEX, GROK].map((name) => `By ${name}.`));
      })();
    }
  });

  it("wakes nobody when it was called off first, and has ended when its report was first", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await (async () => {
        const { caller, room } = await world.atWork();
        const { exec } = (await world.call(caller)).body;
        const [stopped] = await Promise.all([world.api.stopExec(caller, exec.line), world.answer(world.of(CLAUDE))]);
        expect(stopped.status).toBe(200);
        const status = await statusOf(exec.id);
        expect(["canceled", "completed"]).toContain(status);
        expect(await cards(room)).toHaveLength(status === "completed" ? 1 : 0);
        expect(await world.woken(room)).toEqual(status === "completed" ? [world.workspace.agentId] : []);
        expect(await bodiesOf(exec.id)).toEqual(["Nothing has to change."]);
      })();
    }
  });

  it("says nothing in a Task that was closed first", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await (async () => {
        const { ref, caller, room } = await world.atWork();
        const { exec } = (await world.call(caller)).body;
        const [closed] = await Promise.all([world.api.updateTask(world.workspace.owner, ref, { status: "canceled", result: "Dropped" }), world.answer(world.of(CLAUDE))]);
        expect(closed.status).toBe(200);
        const said = (await world.said(room)).map(({ content }) => content);
        const [card, end] = [said.findIndex((content) => content.startsWith("TL;DR")), said.findIndex((content) => content.includes("Dropped") || content.includes("canceled"))];
        expect(await statusOf(exec.id)).toBe(card === -1 ? "canceled" : "completed");
        if (card !== -1) expect(card).toBeLessThan(end);
      })();
    }
  });

  it("is made once with one key, and three at once is all that one computer gets", async () => {
    const { caller, room } = await world.atWork();
    const same = await Promise.all(Array.from({ length: 4 }, () => world.call(caller, { idempotency_key: "k" })));
    expect(same.map(({ status }) => status).toSorted()).toEqual([200, 200, 200, 202]);
    expect(new Set(same.map(({ body }) => body.exec.id)).size).toBe(1);
    expect(world.started()).toHaveLength(1);
    const more = await Promise.all(Array.from({ length: 4 }, () => world.call(caller)));
    expect(more.map(({ status }) => status).toSorted()).toEqual([202, 202, 503, 503]);
    expect(world.started()).toHaveLength(3);
    expect(await world.said(room)).toHaveLength(3);
  });
});
