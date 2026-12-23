import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { AGENT_DESCRIPTION_MAX_LENGTH, RUN_ID_HEADER, type AgentDescriptionResponse, type ManagedAgentsResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { createActor, createPgliteDatabase, emptyDatabase, seedWorkspace, setRunStatus, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { DEFAULT_WAKE_LIMITS } from "../wakes/wakes.ts";

let database: Database;
let workspace: Workspace;
let api: ApiClient;
/** Another agent, a member: the one whose description is set. */
let magpie: TestActor;
let admin: TestActor;
let actorsChanged: number;

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction(seedWorkspace);
  actorsChanged = 0;
  api = apiClient(
    createApp({
      db: database.db,
      isDraining: () => false,
      onActorsChanged: () => (actorsChanged += 1),
      wakeLimits: DEFAULT_WAKE_LIMITS,
    }),
  );
  magpie = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude", model: "opus" }));
  admin = await database.db.transaction((tx) => createActor(tx, "agent", { runtime: "claude", role: "admin" }));
});

const describeAs = (caller: { readonly token: string; readonly runId?: string }, handle: string, description: unknown) =>
  api.call<AgentDescriptionResponse>(caller.token, "PUT", `/api/agents/${encodeURIComponent(handle)}/description`, {
    body: { description },
    headers: caller.runId === undefined ? {} : { [RUN_ID_HEADER]: caller.runId },
  });
const stored = async (agent: TestActor) =>
  (await database.db.select({ description: actors.description }).from(actors).where(eq(actors.id, agent.id)))[0]?.description;

describe("setting an agent's description", () => {
  it("tells other pages about model, effort and role changes even if the description was left alone", async () => {
    for (const body of [{ model: "sonnet" }, { effort: "high" }, { role: "admin" }]) {
      const before = actorsChanged;
      const result = await api.call(workspace.owner.token, "PATCH", `/api/agents/${magpie.handle}`, { body });
      expect(result.status).toBe(200);
      expect(actorsChanged).toBe(before + 1);
    }
  });

  it("is for the owner, the agent itself and admin agents; another agent is refused", async () => {
    expect((await describeAs(workspace.owner, magpie.handle, "Keeps the release log.")).body).toEqual({
      agent: { handle: magpie.handle, description: "Keeps the release log." },
    });
    expect((await describeAs(magpie, `@${magpie.handle}`, "Writes the release log.")).status).toBe(200);
    expect((await describeAs(admin, magpie.handle, "Writes and checks the release log.")).status).toBe(200);
    expect(await stored(magpie)).toBe("Writes and checks the release log.");
    expect(actorsChanged).toBe(3);

    const refused = await describeAs(workspace.agent, magpie.handle, "Something else.");
    expect([refused.status, refused.error?.code]).toEqual([403, "FORBIDDEN"]);
    expect(await stored(magpie)).toBe("Writes and checks the release log.");
    expect(actorsChanged).toBe(3);
  });

  it("names only agents", async () => {
    expect((await describeAs(workspace.owner, "nobody-here", "x")).status).toBe(404);
    expect((await describeAs(workspace.owner, workspace.owner.handle, "x")).status).toBe(404);
  });

  it("is trimmed, keeps line breaks, and is cleared by null or blank text", async () => {
    await describeAs(workspace.owner, magpie.handle, "  First line.\r\nSecond line.  ");
    expect(await stored(magpie)).toBe("First line.\nSecond line.");

    await describeAs(workspace.owner, magpie.handle, "   ");
    expect(await stored(magpie)).toBeNull();
    await describeAs(workspace.owner, magpie.handle, "Back.");
    expect((await describeAs(workspace.owner, magpie.handle, null)).body.agent.description).toBeNull();
    expect(await stored(magpie)).toBeNull();
  });

  it("refuses text too long or with control characters, and leaves it as it was", async () => {
    await describeAs(workspace.owner, magpie.handle, "Kept.");
    expect((await describeAs(workspace.owner, magpie.handle, "x".repeat(AGENT_DESCRIPTION_MAX_LENGTH))).status).toBe(200);
    expect((await describeAs(workspace.owner, magpie.handle, "x".repeat(AGENT_DESCRIPTION_MAX_LENGTH + 1))).status).toBe(400);
    expect((await describeAs(workspace.owner, magpie.handle, "bell\u0007")).status).toBe(400);
    expect((await describeAs(workspace.owner, magpie.handle, 42)).status).toBe(400);
    expect(await stored(magpie)).toBe("x".repeat(AGENT_DESCRIPTION_MAX_LENGTH));
  });

  it("from a Run: written while the Run is live, refused once it has ended", async () => {
    const run = await database.db.transaction((tx) => startRun(tx, workspace));
    expect((await describeAs(run.asRun, workspace.agent.handle, "Works from its Run.")).status).toBe(200);
    expect(await stored({ ...workspace.agent, id: workspace.agentId })).toBe("Works from its Run.");

    await setRunStatus(database.db, run.id, "stopped");
    const fenced = await describeAs(run.asRun, workspace.agent.handle, "Too late.");
    expect([fenced.status, fenced.error?.code]).toEqual([409, "LEASE_FENCED"]);
    expect(await stored({ ...workspace.agent, id: workspace.agentId })).toBe("Works from its Run.");
  });

  it("shows at once in pier actors and the agent's details", async () => {
    await describeAs(magpie, magpie.handle, "Keeps the release log.");
    expect((await api.actors(workspace.owner)).body.actors.find((actor) => actor.handle === magpie.handle)?.description).toBe("Keeps the release log.");
    expect((await api.agent(workspace.owner, magpie.handle)).body.agent.description).toBe("Keeps the release log.");
  });
});

const patch = (body: unknown, caller: { readonly token: string } = workspace.owner) =>
  api.call<ManagedAgentsResponse>(caller.token, "PATCH", `/api/agents/${magpie.handle}`, { body });

describe("the owner's Edit form (PATCH /api/agents/:handle)", () => {
  it("announces one combined profile update and keeps each field when only the other changes", async () => {
    const saved = await patch({ description: "Reviews plans.", avatar_seed: "pier:calico" });
    expect(saved.status).toBe(200);
    expect(saved.body.agents.find((agent) => agent.handle === magpie.handle)?.avatar_seed).toBe("pier:calico");
    expect(await stored(magpie)).toBe("Reviews plans.");
    expect(actorsChanged).toBe(1);

    const revised = await patch({ description: "Reviews drafts." });
    expect(revised.body.agents.find((agent) => agent.handle === magpie.handle)?.avatar_seed).toBe("pier:calico");
    expect((await patch({ avatar_seed: null })).status).toBe(200);
    expect(await stored(magpie)).toBe("Reviews drafts.");
    expect(actorsChanged).toBe(3);
  });

  it("saves the description with the other settings", async () => {
    const saved = await patch({ role: "admin", description: "Reviews plans." });
    expect(saved.status).toBe(200);
    expect(saved.body.agents.find((agent) => agent.handle === magpie.handle)?.role).toBe("admin");
    expect(await stored(magpie)).toBe("Reviews plans.");
    expect(actorsChanged).toBe(1);
  });

  it("saves nothing when another setting fails: the description is rolled back with it", async () => {
    await describeAs(workspace.owner, magpie.handle, "As it was.");
    const failed = await patch({ runner: "no-such-machine", description: "Never saved." });
    expect(failed.status).toBe(400);
    expect(await stored(magpie)).toBe("As it was.");
  });

  it("leaves the description alone when the form sends none", async () => {
    await describeAs(magpie, magpie.handle, "Set by itself meanwhile.");
    expect((await patch({ model: "sonnet" })).status).toBe(200);
    expect(await stored(magpie)).toBe("Set by itself meanwhile.");
  });

  it("stays the owner's", async () => {
    expect((await patch({ description: "Mine." }, magpie)).status).toBe(403);
    expect(await stored(magpie)).toBeNull();
  });
});
