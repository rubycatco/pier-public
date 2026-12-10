import { describe, expect, it } from "vitest";

import { ApiError, UsageError, type Client } from "./api.ts";
import { agentsCommand, runnersCommand } from "./manage.ts";

const fail = (): never => {
  throw new Error("not used");
};

/** A client that records what is sent and answers with a waiting Task, or refuses as an older server would. */
function recording(refuse?: ApiError) {
  const sent: { path: string; body: unknown }[] = [];
  const client: Client = {
    get: fail,
    post: fail,
    put: fail,
    delete: fail,
    upload: fail,
    download: fail,
    patch: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      if (refuse !== undefined) return Promise.reject(refuse);
      return Promise.resolve({ task: { ref: "T-7", title: "Set up", status: "waiting" } } as T);
    },
  };
  return { sent, context: { client, show: () => {} } };
}

describe("asking an owner to approve what the server is to do", () => {
  it("has the Task wait for an approval with the values asked for", async () => {
    const { sent, context } = recording();
    await agentsCommand(context, ["create", "@helper", "--runtime", "codex", "--runner", "mini", "--channel", "#dev", "--channel", "web", "--task", "T-7", "--reason", "Reviews"]);
    await agentsCommand(context, ["set", "@pick", "--model", "default", "--runner", "local", "--task", "T-7"]);
    await runnersCommand(context, ["pause", "mini", "--task", "T-7", "--reason", "Upgrade"]);
    await runnersCommand(context, ["resume", "mini", "--task", "T-7"]);
    expect(sent).toEqual([
      {
        path: "/api/tasks/T-7",
        body: {
          status: "waiting",
          waiting_on: "approval",
          waiting_action: { kind: "create_agent", handle: "helper", runtime: "codex", runner: "mini", channels: ["dev", "web"] },
          waiting_note: "Reviews",
        },
      },
      { path: "/api/tasks/T-7", body: { status: "waiting", waiting_on: "approval", waiting_action: { kind: "update_agent", handle: "pick", model: null, runner: "local" } } },
      { path: "/api/tasks/T-7", body: { status: "waiting", waiting_on: "approval", waiting_action: { kind: "pause_runner", runner: "mini", reason: "Upgrade" } } },
      { path: "/api/tasks/T-7", body: { status: "waiting", waiting_on: "approval", waiting_action: { kind: "resume_runner", runner: "mini" } } },
    ]);
  });

  it("needs a Task to ask in, and something to change", async () => {
    const { sent, context } = recording();
    await expect(agentsCommand(context, ["create", "helper", "--runtime", "codex"])).rejects.toThrow(UsageError);
    await expect(agentsCommand(context, ["set", "@pick", "--task", "T-7"])).rejects.toThrow(UsageError);
    await expect(runnersCommand(context, ["pause", "mini", "--task", "#dev"])).rejects.toThrow(UsageError);
    expect(sent).toEqual([]);
  });

  it("says plainly when the server is too old to take the request, and passes on a value it refuses", async () => {
    const refused = recording(new ApiError(400, { error: { code: "INVALID_REQUEST", message: "✖ Invalid input\n  → at waiting_action.handle" } }));
    await expect(agentsCommand(refused.context, ["create", "Bad Name", "--runtime", "codex", "--task", "T-7"])).rejects.toThrow("at waiting_action.handle");
    const { context } = recording(new ApiError(400, { error: { code: "INVALID_REQUEST", message: 'Unrecognized key: "waiting_action"' } }));
    await expect(runnersCommand(context, ["resume", "mini", "--task", "T-7"])).rejects.toThrow(
      "The server is older than this command and cannot do this yet: ask an owner to do it on the Manage page.",
    );
  });
});

const machine = (id: string, name: string) => ({
  id,
  name,
  online: true,
  connected_at: null,
  created_at: "2026-12-09T00:00:00.000Z",
  agents: ["scout"],
  runtimes: null,
  version: null,
  build_sha: null,
  speaks: null,
  pause: null,
  accepts_work: true,
  task_slots: 2,
});

function machines(refuse?: ApiError) {
  const sent: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: <T>(path: string): Promise<T> => {
      expect(path).toBe("/api/runners");
      return Promise.resolve({ runners: [machine("id-mini", "studio-mini"), machine("id-local", "local")] } as T);
    },
    post: fail,
    put: fail,
    delete: fail,
    upload: fail,
    download: fail,
    patch: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      if (refuse !== undefined) return Promise.reject(refuse);
      return Promise.resolve({ runner: machine("id-mini", (body as { name: string }).name) } as T);
    },
  };
  const show = <T>(response: T, asText: (response: T) => string): void => {
    shown.push(asText(response));
  };
  return { sent, shown, context: { client, show } };
}

describe("renaming a machine (T-162)", () => {
  it("finds the machine by its name and renames it by id, as the Manage page does", async () => {
    const { sent, shown, context } = machines();
    await runnersCommand(context, ["rename", "studio-mini", "mini"]);
    expect(sent).toEqual([{ path: "/api/runners/id-mini", body: { name: "mini" } }]);
    expect(shown[0]).toMatch(/^Renamed studio-mini to mini\.\nmini {2}online; @scout/);
  });

  it("needs both names and a machine that exists, and passes on what the server refuses", async () => {
    const { sent, context } = machines();
    await expect(runnersCommand(context, ["rename", "local"])).rejects.toThrow(UsageError);
    await expect(runnersCommand(context, ["rename", "local", "a", "b"])).rejects.toThrow(UsageError);
    await expect(runnersCommand(context, ["rename", "attic", "loft"])).rejects.toThrow("There is no machine named attic. Machines: studio-mini, local.");
    expect(sent).toEqual([]);

    const refused = new ApiError(403, { error: { code: "FORBIDDEN", message: "Only an owner can do this." } });
    await expect(runnersCommand(machines(refused).context, ["rename", "local", "loft"])).rejects.toBe(refused);
  });
});
