import { describe, expect, it } from "vitest";

import { ApiError, UsageError, type Client } from "./api.ts";
import { TASK_HELP, taskCommand } from "./task.ts";

const fail = (): never => {
  throw new Error("not used");
};

/** A client that records what `pier task create` sends and answers with a Task labelled as the server would. */
function creating(labels: Record<string, string>) {
  const sent: unknown[] = [];
  const shown: string[] = [];
  const task = {
    ref: "T-9", title: "Fix it", status: "todo", waiting_note: null, waiting_since: null, assignee: null, home: null,
    created_at: "2026-12-15T21:00:00Z", created_by: "ada", labels, depends_on: [], result: null, decisions: [], workspaces: [],
  };
  const client: Client = {
    get: fail, put: fail, delete: fail, upload: fail, download: fail, patch: fail,
    post: <T>(_path: string, body: unknown): Promise<T> => {
      sent.push(body);
      return Promise.resolve({ task } as T);
    },
  };
  const context = { client, env: {}, show: <T>(response: T, asText: (response: T) => string) => void shown.push(asText(response)) };
  return { sent, shown, context };
}

describe("the outcome label of a Task made in a Task's session (T-893)", () => {
  it("leaves a label out with --no-label, next to the ones given", async () => {
    const { sent, context } = creating({ phase: "two" });
    await taskCommand(context, ["create", "Fix it", "--label", "phase=two", "--no-label", "outcome"]);
    expect(sent).toEqual([{ title: "Fix it", labels: { phase: "two", outcome: null } }]);
  });

  it("refuses the same label given and left out", async () => {
    const { context } = creating({});
    await expect(taskCommand(context, ["create", "Fix it", "--label", "outcome=D-2", "--no-label", "outcome"])).rejects.toThrow(UsageError);
  });

  it("says where an outcome nobody named comes from, and how to drop it", async () => {
    const { shown, context } = creating({ outcome: "D-165" });
    await taskCommand(context, ["create", "Fix it"]);
    expect(shown[0]?.split("\n").at(-1)).toBe(
      "outcome=D-165 comes from the Task this session works on. If T-9 is not part of that work: pier task update T-9 --no-label outcome",
    );
  });

  it("says nothing of an outcome its maker named", async () => {
    const { shown, context } = creating({ outcome: "D-9" });
    await taskCommand(context, ["create", "Fix it", "--label", "outcome=D-9"]);
    expect(shown[0]).not.toContain("comes from");
  });
});

describe("a Task made from a Doc (T-897)", () => {
  const content = "# Plan\n\n## Split @ada\n\nSplit the work, then ship.\n";

  /** As `creating`, with the Doc's text to read and the server's answer to give. */
  function fromDoc(answer: { labels: Record<string, string>; appended?: { doc: string; version: number } }) {
    const made = creating(answer.labels);
    const read: string[] = [];
    const client: Client = {
      ...made.context.client,
      get: <T>(path: string): Promise<T> => {
        read.push(path);
        return Promise.resolve({ content } as T);
      },
      post: async <T>(path: string, body: unknown): Promise<T> => {
        const response = await made.context.client.post<Record<string, unknown>>(path, body);
        return { ...response, ...(answer.appended === undefined ? {} : { appended_to: answer.appended }) } as T;
      },
    };
    return { ...made, read, context: { ...made.context, client } };
  }

  it("quotes where it comes from at the head of the brief, and says what it got from the Doc", async () => {
    const { sent, shown, read, context } = fromDoc({ labels: { outcome: "D-7" }, appended: { doc: "D-7", version: 4 } });

    await taskCommand(context, ["create", "Split it", "--from-doc", "d-7", "--quote", "then ship."]);

    expect(read).toEqual(["/api/docs/D-7"]);
    expect(sent).toEqual([
      { title: "Split it", from_doc: { doc: "D-7", quote: "then ship." }, brief: "> From D-7 §1「Split @ada」:\n>\n> then ship." },
    ]);
    expect(shown[0]?.split("\n").slice(-2)).toEqual(["outcome=D-7 comes from D-7.", "T-9 was appended to the quoted line of D-7, now version 4."]);
    expect(shown[0]).not.toContain("the Task this session works on");
  });

  it("says nothing of an outcome its maker named or left out", async () => {
    const { shown, context } = fromDoc({ labels: {} });
    await taskCommand(context, ["create", "Split it", "--from-doc", "D-7", "--no-label", "outcome"]);
    expect(shown[0]).not.toContain("comes from");
    expect(shown[0]).not.toContain("appended");
  });

  it("shows the comments that hold the quoted line back, so that the same command goes through", async () => {
    const { shown, read, context } = fromDoc({ labels: {} });
    const comment = {
      number: 3, author: "alice", reply_to: null, state: "published", anchor: { quote: "then ship.", heading: "Split @ada", start: 40, end: 50, changed_in_version: null },
      body: "Not yet.", version: 1, resolved: null, created_at: "2026-12-26T21:00:00Z",
    };
    const held = new ApiError(409, { error: { code: "UNREAD_COMMENTS", message: "There are comments." }, comments: [comment] });
    const client: Client = {
      ...context.client,
      get: <T>(path: string): Promise<T> => (path.endsWith("/comments") ? (read.push(path), Promise.resolve({ comments: [comment] } as T)) : context.client.get<T>(path)),
      post: () => Promise.reject(held),
    };
    expect(await taskCommand({ ...context, client }, ["create", "Split it", "--from-doc", "D-7", "--quote", "then ship."])).toBe(1);
    expect(read.at(-1)).toBe("/api/docs/D-7/comments");
    expect(shown[0]).toContain("Nothing changed: you had not seen [3]");
    expect(shown[0]).toContain("Not yet.");
  });

  it("refuses a quote without a Doc, a Doc and a message, and a Doc named otherwise", async () => {
    const { context } = fromDoc({ labels: {} });
    await expect(taskCommand(context, ["create", "x", "--quote", "then ship."])).rejects.toThrow(UsageError);
    await expect(taskCommand(context, ["create", "x", "--from-doc", "D-7", "--from-msg", "general:3"])).rejects.toThrow(UsageError);
    await expect(taskCommand(context, ["create", "x", "--from-doc", "plan"])).rejects.toThrow(UsageError);
  });
});

describe("the option names agents guess for a Task (T-1498)", () => {
  it("gives the Task to --assignee as to --assign, when it is made and when it is changed", async () => {
    const { sent, context } = creating({});
    const client: Client = { ...context.client, patch: context.client.post };
    for (const option of ["--assign", "--assignee"]) {
      await taskCommand(context, ["create", "Fix it", option, "@ada"]);
      await taskCommand({ ...context, client }, ["update", "T-9", option, "@ada"]);
    }
    expect(sent).toEqual([{ title: "Fix it", assignee: "@ada" }, { assignee: "@ada" }, { title: "Fix it", assignee: "@ada" }, { assignee: "@ada" }]);
    await expect(taskCommand(context, ["update", "T-9", "--assignee", "@ada", "--unassign"])).rejects.toThrow(UsageError);
  });

  it("names the model a Task is written with by --model, when it is made and when it is changed (T-2545)", async () => {
    const { sent, context } = creating({});
    await taskCommand(context, ["create", "Fix it", "--model", "codex-gpt-6.3-astra-xhigh"]);
    await taskCommand({ ...context, client: { ...context.client, patch: context.client.post } }, ["update", "T-9", "--model", "default"]);
    expect(sent).toEqual([{ title: "Fix it", model: "codex-gpt-6.3-astra-xhigh" }, { model: "default" }]);
    expect(TASK_HELP.split("--model <full name>")).toHaveLength(3);
  });

  it("asks for at most --limit Tasks", async () => {
    const { context } = creating({});
    const read: string[] = [];
    const get = <T>(path: string): Promise<T> => {
      read.push(path);
      return Promise.resolve({ tasks: [], truncated: false } as T);
    };
    await taskCommand({ ...context, client: { ...context.client, get } }, ["list", "--status", "all", "--limit", "6"]);
    expect(read).toEqual(["/api/tasks?status=all&limit=6"]);
    expect(TASK_HELP).toContain("--limit <n>");
  });
});

/** A Task another one depends on, as the server names it. */
const link = (ref: string) => ({ ref, title: "Before it", status: "todo" });

/** What `pier task create` shows when the server answers with these dependencies. */
async function created(args: string[], depends_on: ReturnType<typeof link>[]): Promise<string | undefined> {
  const { shown, context } = creating({});
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const { task } = await context.client.post<{ task: object }>(path, body);
    return { task: { ...task, depends_on } } as T;
  };
  await taskCommand({ ...context, client: { ...context.client, post } }, ["create", "Fix it", ...args]);
  return shown[0];
}

describe("a Task in the backlog that needs others first (T-1551)", () => {
  it("says last that it is not picked up when they are done, and what to do if it only waits for them", async () => {
    expect((await created(["--backlog", "--depends-on", "T-3"], [link("T-3")]))?.split("\n").at(-1)).toBe(
      "T-9 is in the backlog, so it is not picked up when T-3 is done. If that is all it waits for: pier task update T-9 --status todo. There it waits by itself, and its assignee is woken once T-3 is done.",
    );
    expect(await created(["--backlog", "--depends-on", "T-3", "--depends-on", "T-4"], [link("T-3"), link("T-4")])).toContain("when T-3, T-4 are done.");
  });

  it("says nothing of it with only one of the two", async () => {
    expect(await created(["--backlog"], [])).not.toContain("backlog");
    expect(await created(["--depends-on", "T-3"], [link("T-3")])).not.toContain("backlog");
  });
});
