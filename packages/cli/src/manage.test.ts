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

  it("says in its receipt that asking again in the Task replaces the request (T-346: four asked, three replaced)", async () => {
    const { context } = recording();
    const task = {
      ref: "T-7", title: "Set up", status: "waiting", waiting_note: null, waiting_since: null, assignee: null, home: null,
      created_at: "2026-12-12T21:00:00Z", created_by: "pick", labels: {}, depends_on: [], result: null, decisions: [], workspaces: [],
    };
    const shown: string[] = [];
    await agentsCommand(
      { client: { ...context.client, patch: <T>() => Promise.resolve({ task } as T) }, show: (response, asText) => void shown.push(asText(response)) },
      ["set", "@pick", "--model", "m", "--task", "T-7"],
    );
    expect(shown[0]?.split("\n").slice(0, 2)).toEqual([
      "Asked; once an owner approves, the server does it and says so in T-7.",
      "Asking the owner anything else in T-7 before they have decided replaces this request, which is then never done, unless you ask it with pier task block T-7 --also. " +
        "Ask for the next change once this one is decided (that wakes you), or in another Task.",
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

/** A client that records what is posted and answers as given. */
function asking(answer: Promise<unknown>) {
  const sent: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: fail, put: fail, patch: fail, delete: fail, upload: fail, download: fail,
    post: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      return answer as Promise<T>;
    },
  };
  return { sent, shown, context: { client, show: <T>(response: T, asText: (response: T) => string) => void shown.push(asText(response)) } };
}

describe("asking the owner in a message, with no Task (T-1027)", () => {
  const message = { conv_seq: 4 };

  it("posts the request in the thread named, and says it waits there for the owner", async () => {
    const { sent, shown, context } = asking(Promise.resolve({ message, replayed: false }));
    await agentsCommand(context, ["create", "@helper", "--runtime", "codex", "--channel", "#dev", "--in", "#dev:12", "--reason", "Reviews"]);
    expect(sent).toEqual([
      { path: "/api/conversations/%23dev%3A12/requests", body: { action: { kind: "create_agent", handle: "helper", runtime: "codex", channels: ["dev"] }, reason: "Reviews" } },
    ]);
    expect(shown[0]?.split("\n")[0]).toBe(
      "Asked in #dev:12 (message 4 there). Once the owner decides, the decision is said under it and wakes you there; approved, the server does it.",
    );
  });

  it("says when the same request was asked already and nothing new was sent", async () => {
    const { shown, context } = asking(Promise.resolve({ message, replayed: true }));
    await agentsCommand(context, ["create", "helper", "--runtime", "codex", "--in", "@owner"]);
    expect(shown).toEqual(["You asked this already (message 4 in @owner) and it still waits for the owner: nothing new was sent."]);
  });

  it("asks in one place only", async () => {
    const { sent, context } = asking(Promise.resolve({ message, replayed: false }));
    await expect(agentsCommand(context, ["create", "helper", "--runtime", "codex", "--in", "#dev:12", "--task", "T-7"])).rejects.toThrow(UsageError);
    expect(sent).toEqual([]);
  });

  it("calls a server without the route older, and passes on any other 404 as it is", async () => {
    const older = asking(Promise.reject(new ApiError(404, { error: { code: "NOT_FOUND", message: "No route for POST /api/conversations/%23dev%3A12/requests." } })));
    await expect(agentsCommand(older.context, ["create", "helper", "--runtime", "codex", "--in", "#dev:12"])).rejects.toThrow(
      "The server is older than this command and cannot ask in a message yet: ask in a Task with --task T-n.",
    );
    const unknown = asking(Promise.reject(new ApiError(404, { error: { code: "NOT_FOUND", message: "No computer mini." } })));
    await expect(agentsCommand(unknown.context, ["create", "helper", "--runtime", "codex", "--runner", "mini", "--in", "#dev:12"])).rejects.toThrow("No computer mini.");
  });
});

function describing() {
  const sent: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: fail,
    post: fail,
    patch: fail,
    delete: fail,
    upload: fail,
    download: fail,
    put: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      const description = (body as { description: string | null }).description;
      return Promise.resolve({ agent: { handle: "scout", description: description === null ? null : description.trim() } } as T);
    },
  };
  return { sent, shown, context: { client, show: <T>(response: T, asText: (response: T) => string) => void shown.push(asText(response)) } };
}

describe("pier agents describe", () => {
  it("sets it at once, and clears it only with --clear", async () => {
    const { sent, shown, context } = describing();
    await agentsCommand(context, ["describe", "@scout", "Runtime and wakes.\nAlso the daemon."]);
    await agentsCommand(context, ["describe", "scout", "--clear"]);
    expect(sent).toEqual([
      { path: "/api/agents/scout/description", body: { description: "Runtime and wakes.\nAlso the daemon." } },
      { path: "/api/agents/scout/description", body: { description: null } },
    ]);
    expect(shown).toEqual(["@scout is described as:\n  │ Runtime and wakes.\n  │ Also the daemon.", "@scout has no description now."]);
  });

  it("refuses blank text, so a file that read nothing does not wipe it, and text with --clear", async () => {
    const { sent, context } = describing();
    await expect(agentsCommand(context, ["describe", "@scout", "  "])).rejects.toThrow(UsageError);
    await expect(agentsCommand(context, ["describe", "@scout"])).rejects.toThrow(UsageError);
    await expect(agentsCommand(context, ["describe", "@scout", "text", "--clear"])).rejects.toThrow(UsageError);
    await expect(agentsCommand(context, ["describe"])).rejects.toThrow(UsageError);
    expect(sent).toEqual([]);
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

describe("listing the machines", () => {
  it("says which share new Tasks with others, and the repositories a Task can start in", async () => {
    const { shown, context } = machines();
    const listed = [{ ...machine("id-mini", "studio-mini"), open: true, repositories: ["app", "site"] }, { ...machine("id-local", "local"), open: false, repositories: [] }, machine("id-old", "old")];
    await runnersCommand({ ...context, client: { ...context.client, get: <T>() => Promise.resolve({ runners: listed } as T) } }, []);
    expect(shown[0]?.split("\n")).toEqual([
      "studio-mini  online, shares new Tasks; @scout; repositories app, site",
      "local  online; @scout",
      "old  online; @scout",
    ]);
  });
});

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
