import { describe, expect, it, vi } from "vitest";

import { RUNTIME_ACCOUNT_TIMING, RUNTIME_LOGIN_TIMING, RUNTIME_USAGE_TIMING } from "@pier/shared/protocol";

import { createOpening } from "../kept/opening.ts";
import { serverClock } from "../serverClock.ts";
import { ApiError, createApi } from "./client.ts";
import { signIn } from "./signIn.ts";
import { withFetchCause } from "./fetchCause.ts";

const answering = (status: number, body: unknown) =>
  vi.fn<typeof fetch>(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));

const requestOf = (fetchMock: ReturnType<typeof answering>, call = 0) => {
  const [path, init] = fetchMock.mock.calls[call] ?? [];
  return { path, method: init?.method, headers: init?.headers, body: init?.body };
};

describe("request deadlines", () => {
  it.each(["fetch", "success body", "error body", "profile body"])("reports a timeout during %s as an API error", async (stage) => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const stop = () => {
      controller.abort(new DOMException("The request timed out.", "TimeoutError"));
      throw controller.signal.reason;
    };
    const request = vi.fn<typeof fetch>(async () => {
      if (stage === "fetch") return stop();
      const response = new Response(null, { status: stage === "error body" ? 500 : 200 });
      response.json = async () => stop();
      return response;
    });
    try {
      const api = createApi("t", { fetch: request });
      const answer = stage === "profile body" ? api.me() : api.inbox();
      await expect(answer).rejects.toMatchObject({ name: "ApiError", status: 0, code: "SERVER_UNREACHABLE", message: expect.stringMatching(/timed out/i) });
      expect(deadline).toHaveBeenCalledWith(30_000);
      expect(request.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      deadline.mockRestore();
    }
  });

  it("lets the server wait for a sign-in's code and for its end (T-2266)", async () => {
    const request = answering(200, {});
    const api = createApi("t", { fetch: request });
    const deadline = vi.spyOn(AbortSignal, "timeout");
    try {
      await api.startRuntimeLogin("runner", "codex");
      await api.runtimeLogin("runner", "codex");
      await api.cancelRuntimeLogin("runner", "codex", "one");
      expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([RUNTIME_LOGIN_TIMING.codeWaitMs + 10_000, 30_000, RUNTIME_LOGIN_TIMING.cancelWaitMs + 10_000]);
      const path = "/api/runners/runner/runtime-logins/codex";
      expect(request.mock.calls.map(([url, init]) => `${init?.method} ${url}`)).toEqual([`POST ${path}`, `GET ${path}`, `DELETE ${path}/one`]);
    } finally {
      deadline.mockRestore();
    }
  });

  it("lets the server finish listing and switching accounts and spending a reset", async () => {
    const request = answering(200, {});
    const api = createApi("t", { fetch: request });
    const deadline = vi.spyOn(AbortSignal, "timeout");
    try {
      await api.runtimeAccounts("runner", "codex");
      await api.switchRuntimeAccount("runner", "codex", "work");
      await api.spendLimitReset("runner", "codex", { idempotency_key: "test-reset" });
      await api.runtimeUsage("runner", "codex", true);
      const accounts = RUNTIME_ACCOUNT_TIMING.serverWaitMs + 10_000;
      expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([accounts, accounts, RUNTIME_USAGE_TIMING.resetTimeoutMs + 20_000, 30_000]);
      for (const [i, [, init]] of request.mock.calls.entries()) expect(init?.signal).toBe(deadline.mock.results[i]?.value);
    } finally {
      deadline.mockRestore();
    }
  });

  it("gives Task completion and code reviews time to hear back from the worktree", async () => {
    const request = answering(200, {});
    const api = createApi("t", { fetch: request });
    const deadline = vi.spyOn(AbortSignal, "timeout");
    try {
      await api.updateTask("T-42", { status: "done", result: "Fixed." });
      await api.updateTask("T-42", { status: "in_progress" });
      await api.reviewTask("T-42", { plan: "T-42:5" });
      await api.reviewTask("T-42", {});
      await api.reviewTask("T-42", { pr: 81 });
      expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([55_000, 30_000, 30_000, 45_000, 145_000]);
      for (const [i, [, init]] of request.mock.calls.entries()) expect(init?.signal).toBe(deadline.mock.results[i]?.value);
    } finally {
      deadline.mockRestore();
    }
  });

  it("leaves long polls, Run logs and file transfers alone but limits starting a side question and ordinary writes", async () => {
    const request = answering(200, {});
    const api = createApi("t", { fetch: request });
    await api.sideQuestion("q", 25);
    await api.runLogs("r");
    await api.attach("#general", new File(["notes"], "notes.txt"));
    await api.attachment("/api/attachments/id/notes.txt");
    await api.askSideQuestion("r", "What happened?");
    await api.comment("D-1", { body: "Thanks." });
    expect(request.mock.calls.map(([, init]) => init?.signal != null)).toEqual([false, false, false, false, true, true]);
  });
});

describe("a request", () => {
  it("carries the token, and addresses a conversation by its target however it is spelled", async () => {
    const fetchMock = answering(200, { messages: [] });
    const api = createApi("pier_usr_mine", { fetch: fetchMock });

    await api.messages("#a/b c", { limit: 50 });
    await api.messages("@keel", { after: 7, limit: 20 });
    await api.messages("#general", { before: 4, limit: 20 });

    expect(requestOf(fetchMock)).toEqual({
      path: "/api/conversations/%23a%2Fb%20c/messages?peek=true&limit=50",
      method: "GET",
      headers: { authorization: "Bearer pier_usr_mine" },
      body: undefined,
    });
    expect(requestOf(fetchMock, 1).path).toBe("/api/conversations/%40keel/messages?peek=true&limit=20&after=7");
    expect(requestOf(fetchMock, 2).path).toBe("/api/conversations/%23general/messages?peek=true&limit=20&before=4");
  });

  it("says why a GET is made while a cause is set, and never on a write or after an await (T-1351)", async () => {
    const fetchMock = answering(200, { tasks: [], truncated: false });
    const api = createApi("t", { fetch: fetchMock });

    await withFetchCause("task", () => api.tasks("closed", 30));
    await withFetchCause("task", async () => {
      await api.tasks("closed", 30);
      await api.tasks("closed", 30);
    });
    await withFetchCause("conv", () => api.send("#general", "hello", "key-1"));
    await api.tasks("closed", 30);

    expect(fetchMock.mock.calls.map(([, init]) => (init?.headers as Record<string, string> | undefined)?.["x-pier-cause"])).toEqual([
      "task",
      "task",
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("says why a GET is made on a page that waits for its sign-in to be checked, and once it was (T-2122)", async () => {
    const fetchMock = answering(200, { tasks: [], truncated: false });
    const opening = createOpening();
    const api = createApi("t", { fetch: fetchMock, opening });

    const waited = withFetchCause("verified", () => api.tasks("closed", 30));
    opening.confirmed();
    opening.connected();
    await waited;
    await withFetchCause("task", () => api.tasks("closed", 30));
    await api.tasks("closed", 30);

    expect(fetchMock.mock.calls.map(([, init]) => (init?.headers as Record<string, string> | undefined)?.["x-pier-cause"])).toEqual([
      "verified",
      "task",
      undefined,
    ]);
  });

  it("sends a message with its idempotency key, and never forces it", async () => {
    const fetchMock = answering(201, { message: {}, replayed: false });

    await createApi("t", { fetch: fetchMock }).send("#general", "hello", "key-1");

    expect(requestOf(fetchMock)).toEqual({
      path: "/api/conversations/%23general/messages",
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ content: "hello", idempotency_key: "key-1" }),
    });
  });

  it("searches messages and Docs with GET /api/search, naming the order only when it is the newest first", async () => {
    const fetchMock = answering(200, { results: [], truncated: false, docs: [], docs_truncated: false });
    const api = createApi("t", { fetch: fetchMock });

    await api.search("fly 部署");
    await api.search("a+b & c", "newest");

    expect(requestOf(fetchMock)).toEqual({
      path: "/api/search?q=fly+%E9%83%A8%E7%BD%B2",
      method: "GET",
      headers: { authorization: "Bearer t" },
      body: undefined,
    });
    expect(requestOf(fetchMock, 1).path).toBe("/api/search?q=a%2Bb+%26+c&sort=newest");
  });

  it("marks a conversation read up to a message", async () => {
    const fetchMock = answering(200, { last_read_seq: 9 });

    expect(await createApi("t", { fetch: fetchMock }).markRead("@keel", 9)).toEqual({ last_read_seq: 9 });
    expect(requestOf(fetchMock)).toMatchObject({
      path: "/api/conversations/%40keel/read",
      method: "POST",
      body: JSON.stringify({ up_to_seq: 9 }),
    });
  });

  it("marks all followed Task or Doc conversations read via /api/inbox/read", async () => {
    const fetchMock = answering(200, { marked: 12 });

    expect(await createApi("t", { fetch: fetchMock }).markAllRead("task")).toEqual({ marked: 12 });
    expect(requestOf(fetchMock)).toEqual({
      path: "/api/inbox/read",
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ kind: "task" }),
    });
  });

  it("toggles whether a joined agent watches a channel via /api/conversations/:target/watch", async () => {
    const fetchMock = answering(200, { target: "#dev", handle: "pick", watching: true });

    expect(await createApi("t", { fetch: fetchMock }).setConversationWatching("#dev", { handle: "pick", on: true })).toEqual({
      target: "#dev",
      handle: "pick",
      watching: true,
    });
    expect(requestOf(fetchMock)).toEqual({
      path: "/api/conversations/%23dev/watch",
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ handle: "pick", on: true }),
    });
  });

  it("fetches Doc comments normally or with ?peek=true when the Comments pane is hidden", async () => {
    const fetchMock = answering(200, { comments: [], unseen_comments: 0 });
    const api = createApi("t", { fetch: fetchMock });

    await api.docComments("D-12");
    await api.docComments("D-12", { peek: false });
    await api.docComments("D-12", { peek: true });
    await api.docComments("D-12", { peek: false, seenVersion: 3, seenStatus: "working" });
    await api.markDocRead("D-12", { version: 3, status: "working", comment_seq: null });

    expect(requestOf(fetchMock, 0).path).toBe("/api/docs/D-12/comments");
    expect(requestOf(fetchMock, 1).path).toBe("/api/docs/D-12/comments");
    expect(requestOf(fetchMock, 2).path).toBe("/api/docs/D-12/comments?peek=true");
    expect(requestOf(fetchMock, 3)).toMatchObject({
      path: "/api/docs/D-12/comments",
      method: "GET",
      headers: {
        authorization: "Bearer t",
        "x-pier-seen-doc-version": "3",
        "x-pier-seen-doc-status": "working",
      },
    });
    expect(requestOf(fetchMock, 4)).toEqual({
      path: "/api/docs/D-12/read",
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ version: 3, status: "working", comment_seq: null }),
    });
  });

  it("tells the page's estimate of the server's clock the time each answer carries (T-1186)", async () => {
    // The server's clock runs an hour ahead of this one; a failure tells the time as well.
    const ahead = 3_600_000;
    const dated = (status: number) => vi.fn<typeof fetch>(async () =>
      new Response("{}", { status, headers: { date: new Date(Date.now() + ahead).toUTCString() } }));
    await createApi("t", { fetch: dated(200) }).inbox();
    await expect(createApi("t", { fetch: dated(503) }).inbox()).rejects.toBeInstanceOf(ApiError);
    expect(Math.abs(serverClock.now() - Date.now() - ahead)).toBeLessThan(2_000);
  });

  it("fetches unread inbox or participated Activity pages via /api/inbox", async () => {
    const fetchMock = answering(200, { entries: [], next_before: null });
    const api = createApi("t", { fetch: fetchMock });

    await api.inbox();
    await api.activity();
    await api.activity({ before: "2026-12-08T10:56:41.123456Z_1b4e28ba-2fa1-41d2-883f-0016d3cca427", limit: 50 });

    expect([0, 1, 2].map((call) => requestOf(fetchMock, call).path)).toEqual([
      "/api/inbox",
      "/api/inbox?include_read=true",
      "/api/inbox?include_read=true&before=2026-12-08T10%3A56%3A41.123456Z_1b4e28ba-2fa1-41d2-883f-0016d3cca427&limit=50",
    ]);
  });
});

describe("downloading the CLI", () => {
  const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const target = { version: "1.0.0", gitSha: "a".repeat(40), protocols: [1], sha256, url: `/api/runner/package/${sha256}.tgz`, installScript: false };

  it("checks the bytes before offering them to save", async () => {
    const api = createApi("t", { fetch: answering(200, "abc") });
    expect(await (await api.downloadRunnerPackage(target)).text()).toBe("abc");
    await expect(createApi("t", { fetch: answering(200, "abd") }).downloadRunnerPackage(target)).rejects.toThrow("checksum");
  });

  it("only sends credentials to the expected download path and recognizes an empty release", async () => {
    const request = answering(404, { error: "no_package" });
    const api = createApi("t", { fetch: request });
    await expect(api.downloadRunnerPackage({ ...target, url: "/other" })).rejects.toThrow("URL");
    expect(request).not.toHaveBeenCalled();
    expect(await api.runnerPackage()).toBeNull();
  });
});

describe("a request about an agent", () => {
  it("asks for its details by its handle", async () => {
    const fetchMock = answering(200, { agent: {}, usage: {}, runs: [] });

    await createApi("t", { fetch: fetchMock }).agent("scout");

    expect(requestOf(fetchMock)).toMatchObject({ path: "/api/agents/scout", method: "GET" });
  });

  it("changes a computer's task_slots with PATCH /api/runners/:id", async () => {
    const fetchMock = answering(200, { runner: { id: "r1", task_slots: 6 } });

    await createApi("t", { fetch: fetchMock }).updateRunner("r/1", { task_slots: 6 });

    expect(requestOf(fetchMock)).toMatchObject({
      path: "/api/runners/r%2F1",
      method: "PATCH",
      body: JSON.stringify({ task_slots: 6 }),
    });
  });

  it("asks for its usage for a period, and passes a chosen group key verbatim", async () => {
    const fetchMock = answering(200, { runs: [] });
    const api = createApi("t", { fetch: fetchMock });

    await api.agentUsage("scout");
    await api.agentUsage("scout", { period: "24h", group: null });
    await api.agentUsage("scout", { period: "7d", group: "task:5e000000-0000-4000-8000-000000000001" });
    await api.agentUsage("scout", { period: "all", group: "hidden_conversation" });

    expect([0, 1, 2, 3].map((call) => requestOf(fetchMock, call).path)).toEqual([
      "/api/agents/scout/usage",
      "/api/agents/scout/usage?period=24h",
      "/api/agents/scout/usage?period=7d&group=task%3A5e000000-0000-4000-8000-000000000001",
      "/api/agents/scout/usage?period=all&group=hidden_conversation",
    ]);
  });
});

describe("a side question", () => {
  it("is asked of a Run with POST, and read with GET, waiting as long as asked", async () => {
    const fetchMock = answering(202, { id: "q1", run_id: "r1", status: "pending", asked_at: "2026-12-07T08:00:00.000Z" });
    const api = createApi("t", { fetch: fetchMock });

    await api.askSideQuestion("r/1", "What are you doing?");
    await api.sideQuestion("q 1", 25);

    expect(requestOf(fetchMock)).toMatchObject({ path: "/api/runs/r%2F1/side-questions", method: "POST", body: JSON.stringify({ question: "What are you doing?" }) });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: "/api/side-questions/q%201?wait=25", method: "GET", body: undefined });
  });
});

describe("a request about Tasks", () => {
  it("lists the open ones or the closed ones, reads one, makes one and changes one", async () => {
    const fetchMock = answering(200, { tasks: [], truncated: false });
    const api = createApi("t", { fetch: fetchMock });

    await api.tasks("open", 200);
    await api.tasks("closed", 30);
    await api.task("T-42");
    await api.createTask({ title: "Fix the clock test", assignee: "keel" });
    await api.updateTask("T-42", { status: "done", result: "Fixed." });
    await api.tasksUndeployed();

    expect([0, 1, 2, 5].map((call) => [requestOf(fetchMock, call).method, requestOf(fetchMock, call).path])).toEqual([
      ["GET", "/api/tasks?status=backlog%2Ctodo%2Cin_progress%2Cwaiting&limit=200"],
      ["GET", "/api/tasks?status=done%2Ccanceled&limit=30"],
      ["GET", "/api/tasks/T-42"],
      ["GET", "/api/tasks?status=done&undeployed=true&limit=200"],
    ]);
    expect(requestOf(fetchMock, 3)).toMatchObject({
      path: "/api/tasks",
      method: "POST",
      body: JSON.stringify({ title: "Fix the clock test", assignee: "keel" }),
    });
    expect(requestOf(fetchMock, 4)).toEqual({
      path: "/api/tasks/T-42",
      method: "PATCH",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ status: "done", result: "Fixed." }),
    });
  });

  it("requests pinned-only Docs with pinned=true and omits it otherwise", async () => {
    const fetchMock = answering(200, { docs: [] });
    const api = createApi("t", { fetch: fetchMock });

    await api.docs();
    await api.docs({ pinned: true });
    await api.docs({ pinned: false, status: "active" });

    expect([0, 1, 2].map((call) => [requestOf(fetchMock, call).method, requestOf(fetchMock, call).path])).toEqual([
      ["GET", "/api/docs"],
      ["GET", "/api/docs?pinned=true"],
      ["GET", "/api/docs?status=active"],
    ]);
  });
});

describe("a request that fails", () => {
  it("is reported with the server's own code and words", async () => {
    const api = createApi("t", {
      fetch: answering(404, { error: { code: "CONVERSATION_NOT_FOUND", message: "Conversation #nope was not found" } }),
    });

    const error = await api.messages("#nope", { limit: 50 }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "CONVERSATION_NOT_FOUND", message: "Conversation #nope was not found" });
  });

  it("says so when the token is no longer accepted, and only then", async () => {
    const onUnauthenticated = vi.fn();
    const refused = createApi("t", {
      fetch: answering(401, { error: { code: "UNAUTHENTICATED", message: "Send a valid token." } }),
      onUnauthenticated,
    });
    const forbidden = createApi("t", {
      fetch: answering(403, { error: { code: "FORBIDDEN", message: "No." } }),
      onUnauthenticated,
    });

    await expect(forbidden.inbox()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(onUnauthenticated).not.toHaveBeenCalled();
    await expect(refused.inbox()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it("is reported as unreachable when no answer came, and as an internal error when the answer is not the API's", async () => {
    const offline = createApi("t", {
      fetch: vi.fn<typeof fetch>(async () => {
        throw new TypeError("Failed to fetch");
      }),
    });
    const proxy = createApi("t", { fetch: answering(502, "<html>Bad Gateway</html>") });

    await expect(offline.me()).rejects.toMatchObject({ status: 0, code: "SERVER_UNREACHABLE" });
    await expect(proxy.me()).rejects.toMatchObject({
      status: 502,
      code: "INTERNAL",
      message: "The server answered with HTTP 502.",
    });
  });
});

describe("a request about Docs", () => {
  it("writes the whole Doc with PUT, and a refusal keeps what the server said besides its message", async () => {
    const conflicts = [{ base: "a", theirs: "b", their_authors: ["keel"], yours: "c" }];
    const fetchMock = answering(409, { error: { code: "DOC_CONFLICT", message: "Nothing was written." }, version: 3, conflicts });

    const refused = await createApi("t", { fetch: fetchMock })
      .submitDoc("D-2", { base_version: 1, content: "c", publish_drafts: true })
      .catch((error: unknown) => error);

    expect(requestOf(fetchMock)).toMatchObject({ path: "/api/docs/D-2/content", method: "PUT" });
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 409, code: "DOC_CONFLICT", body: { version: 3, conflicts } });
  });

  it("uploads a file as the body, of its own type, to the conversation and under the name given in the query", async () => {
    const fetchMock = answering(201, { attachment: { id: "x" } });
    const file = new File(["png bytes"], "shot 1.png", { type: "image/png" });

    await createApi("t", { fetch: fetchMock }).attach("#general", file);

    expect(requestOf(fetchMock)).toEqual({
      path: "/api/attachments?to=%23general&name=shot+1.png",
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "image/png" },
      body: file,
    });
  });
});

describe("a request about wake traces", () => {
  it("reads a message trace for receipts and pages through a workroom's traces for Flow", async () => {
    const fetchMock = answering(200, { traces: [], next_before: null });
    const api = createApi("t", { fetch: fetchMock });
    const room = { conversationId: "1b4e28ba-2fa1-41d2-883f-0016d3cca427", limit: 500 };
    await api.messageTrace("m/1");
    await api.debugTraces(room);
    await api.debugTraces({ ...room, before: "2026-12-07T08:00:00.000Z_12" });

    const path = `/api/debug/traces?conversation_id=${room.conversationId}`;
    expect(requestOf(fetchMock, 0)).toMatchObject({ path: "/api/debug/messages/m%2F1/trace", method: "GET" });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: `${path}&limit=500`, method: "GET" });
    expect(requestOf(fetchMock, 2)).toMatchObject({
      path: `${path}&before=2026-12-07T08%3A00%3A00.000Z_12&limit=500`,
      method: "GET",
    });
  });

  it("queries Tasks by origin message ids and references across all statuses without calling the server for empty batches", async () => {
    const fetchMock = answering(200, { tasks: [], truncated: false });
    const api = createApi("t", { fetch: fetchMock });

    expect(await api.tasksByOrigin([])).toEqual({ tasks: [], truncated: false });
    expect(await api.tasksByRefs([])).toEqual({ tasks: [], truncated: false });
    expect(fetchMock).not.toHaveBeenCalled();

    await api.tasksByOrigin(["1b4e28ba-2fa1-41d2-883f-0016d3cca427", "2c5f39cb-3fb2-42e3-994f-1127e4ddb538"]);
    await api.tasksByRefs(["T-40", "T-41"]);

    expect(requestOf(fetchMock, 0)).toMatchObject({
      path: "/api/tasks?status=all&origin_message_id=1b4e28ba-2fa1-41d2-883f-0016d3cca427%2C2c5f39cb-3fb2-42e3-994f-1127e4ddb538&limit=200",
      method: "GET",
    });
    expect(requestOf(fetchMock, 1)).toMatchObject({
      path: "/api/tasks?status=all&ref=T-40%2CT-41&limit=200",
      method: "GET",
    });

    let callIndex = 0;
    const pagedFetch = vi.fn<typeof fetch>(async () => {
      callIndex += 1;
      return new Response(
        JSON.stringify(
          callIndex === 1
            ? { tasks: [{ ref: "T-205" }, { ref: "T-6" }], truncated: true }
            : { tasks: [{ ref: "T-2" }], truncated: false },
        ),
        { status: 200 },
      );
    });
    const paged = await createApi("t", { fetch: pagedFetch }).tasksByOrigin(["1b4e28ba-2fa1-41d2-883f-0016d3cca427"]);
    expect(paged).toEqual({ tasks: [{ ref: "T-205" }, { ref: "T-6" }, { ref: "T-2" }], truncated: false });
    callIndex = 0;
    expect(await createApi("t", { fetch: pagedFetch }).tasks("open", 200)).toEqual(paged);
    expect(requestOf(pagedFetch, 3).path).toContain("&before=T-6");
    expect(requestOf(pagedFetch, 0).path).toBe("/api/tasks?status=all&origin_message_id=1b4e28ba-2fa1-41d2-883f-0016d3cca427&limit=200");
    expect(requestOf(pagedFetch, 1).path).toBe("/api/tasks?status=all&origin_message_id=1b4e28ba-2fa1-41d2-883f-0016d3cca427&limit=200&before=T-6");
  });
});

describe("a request about the running server's release", () => {
  it("reads /api/version and /api/changelog with optional cursor and audience", async () => {
    const fetchMock = answering(200, { product: "pier", api_majors: [1], capabilities: [], continuous: false, entries: [] });
    const api = createApi("t", { fetch: fetchMock });

    await api.version();
    await api.changelog();
    await api.changelog({ since: "5436f5f3092672df83cc2b330fe26bfceabb33c6", audience: "agent" });

    expect(requestOf(fetchMock, 0)).toMatchObject({ path: "/api/version", method: "GET" });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: "/api/changelog", method: "GET" });
    expect(requestOf(fetchMock, 2)).toMatchObject({
      path: "/api/changelog?since=5436f5f3092672df83cc2b330fe26bfceabb33c6&audience=agent",
      method: "GET",
    });
  });

  it("lists channels with optional archived=include and posts archive/unarchive by immutable channel id", async () => {
    const fetchMock = answering(200, { channels: [], channel: {} });
    const api = createApi("t", { fetch: fetchMock });
    const id = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";

    await api.channels();
    await api.channels({ archived: "include" });
    await api.archiveChannel(id);
    await api.unarchiveChannel(id);
    await api.unarchiveChannel(id, { name: "ops-restored" });

    expect(requestOf(fetchMock, 0)).toMatchObject({ path: "/api/channels", method: "GET" });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: "/api/channels?archived=include", method: "GET" });
    expect(requestOf(fetchMock, 2)).toMatchObject({ path: `/api/channels/${id}/archive`, method: "POST", body: "{}" });
    expect(requestOf(fetchMock, 3)).toMatchObject({ path: `/api/channels/${id}/unarchive`, method: "POST", body: "{}" });
    expect(requestOf(fetchMock, 4)).toMatchObject({
      path: `/api/channels/${id}/unarchive`,
      method: "POST",
      body: JSON.stringify({ name: "ops-restored" }),
    });
  });

  it("lists actors with archived agents, and archives and unarchives an agent by handle (T-239)", async () => {
    const fetchMock = answering(200, { actors: [], agent: {} });
    const api = createApi("t", { fetch: fetchMock });

    await api.actors();
    await api.actors("#general");
    await api.archiveAgent("magpie");
    await api.unarchiveAgent("magpie");

    expect(requestOf(fetchMock, 0)).toMatchObject({ path: "/api/actors?archived=include", method: "GET" });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: "/api/actors?target=%23general", method: "GET" });
    expect(requestOf(fetchMock, 2)).toMatchObject({ path: "/api/agents/magpie/archive", method: "POST", body: "{}" });
    expect(requestOf(fetchMock, 3)).toMatchObject({ path: "/api/agents/magpie/unarchive", method: "POST", body: "{}" });
  });

  it("lists pending wakes across all visible conversations or for one target via /api/wakes", async () => {
    const fetchMock = answering(200, { wakes: [] });
    const api = createApi("t", { fetch: fetchMock });

    await api.wakes();
    await api.wakes("T-201");

    expect(requestOf(fetchMock, 0)).toMatchObject({ path: "/api/wakes", method: "GET" });
    expect(requestOf(fetchMock, 1)).toMatchObject({ path: "/api/wakes?conversation=T-201", method: "GET" });
  });
});

const refusal = () => new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Sign in." } }), { status: 401 });
const meAnswer = () => new Response(JSON.stringify({ actor: { id: "a", handle: "a", kind: "human", role: "owner" } }), { status: 200 });
const sentKey = (init: RequestInit | undefined) => new Headers(init?.headers).get("x-pier-session-key");
function storageWith(key: string) {
  const items = new Map([["pier.sessionKey", key]]);
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
    removeItem: (name: string) => void items.delete(name),
  });
  return items;
}

/** What a sign-in stores: its key, and who it is, bound to that key. */
function renew(items: Map<string, string>, key: string, actorId: string): void {
  items.set("pier.sessionKey", key);
  items.set("pier.sessionActor", JSON.stringify({ sessionKey: key, actor: { id: actorId, handle: actorId, kind: "human", role: "owner" } }));
}

describe("a refusal after this page signed in again", () => {

  it("asks again under the new sign-in when the request went out with the old key, instead of signing the new one out", async () => {
    const items = storageWith("old");
    try {
      const fetchMock = vi.fn<typeof fetch>(async (_path, init) => {
        if (sentKey(init) !== "old") return meAnswer();
        renew(items, "new", "a"); // Renewed while this request was on its way.
        return refusal();
      });
      const refused = vi.fn();

      await createApi(undefined, { fetch: fetchMock, onUnauthenticated: refused, actorId: "a" }).me();

      expect(fetchMock.mock.calls.map(([, init]) => sentKey(init))).toEqual(["old", "new"]);
      expect(refused).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for a sign-in under way, whose cookie may already be in use, then asks again under its key", async () => {
    renew(storageWith("old"), "old", "a");
    const tails = new Map<string, Promise<void>>();
    vi.stubGlobal("navigator", { locks: { request: (name: string, work: () => Promise<unknown>) => {
      const run = (tails.get(name) ?? Promise.resolve()).then(work);
      tails.set(name, run.then(() => undefined, () => undefined));
      return run;
    } } });
    try {
      let answerLogin: ((response: Response) => void) | undefined;
      const login = vi.fn<typeof fetch>(() => new Promise((resolve) => { answerLogin = resolve; }));
      const signingIn = signIn({ token: "pier_usr_mine" }, login);
      await vi.waitFor(() => expect(login).toHaveBeenCalled());
      const fetchMock = vi.fn<typeof fetch>(async (_path, init) => (sentKey(init) === "new" ? meAnswer() : refusal()));
      const refused = vi.fn();

      const asking = createApi(undefined, { fetch: fetchMock, onUnauthenticated: refused, actorId: "a" }).me();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      answerLogin?.(new Response(JSON.stringify({ actor: { id: "a", handle: "a", kind: "human", role: "owner" }, session_key: "new" }), { status: 200 }));
      await Promise.all([signingIn, asking]);

      expect(fetchMock.mock.calls.map(([, init]) => sentKey(init))).toEqual(["old", "new"]);
      expect(refused).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores an old refusal instead of signing out the person who replaced it", async () => {
    const items = storageWith("old");
    try {
      const fetchMock = vi.fn<typeof fetch>(async () => {
        renew(items, "theirs", "b");
        return refusal();
      });
      const refused = vi.fn();

      await expect(createApi(undefined, { fetch: fetchMock, onUnauthenticated: refused, actorId: "a" }).send("#general", "mine", "k")).rejects.toThrow(ApiError);

      expect([fetchMock.mock.calls.length, refused.mock.calls.length]).toEqual([1, 0]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still signs out when the current sign-in itself is refused, asking once only", async () => {
    storageWith("current");
    try {
      const fetchMock = vi.fn<typeof fetch>(async () => refusal());
      const refused = vi.fn();

      await expect(createApi(undefined, { fetch: fetchMock, onUnauthenticated: refused, actorId: "a" }).me()).rejects.toThrow(ApiError);

      expect([fetchMock.mock.calls.length, refused.mock.calls.length]).toEqual([1, 1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("blocks sends, reads and uploads before the old page hears about another tab's sign-in", async () => {
  const items = storageWith("old");
  const request = answering(200, {});
  const upload = vi.fn();
  vi.stubGlobal("XMLHttpRequest", upload);
  try {
    const page = createApi(undefined, { actorId: "a", fetch: request });
    renew(items, "theirs", "b");
    await expect(page.send("#general", "mine", "k")).rejects.toThrow("sign-in has changed");
    await expect(page.inbox()).rejects.toThrow("sign-in has changed");
    await expect(page.attach("#general", new File(["mine"], "mine.txt"), {
      signal: new AbortController().signal, onProgress: () => {},
    })).rejects.toThrow("sign-in has changed");
    expect(request).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("only refreshes the offline profile under the key that sent the avatar change", async () => {
  const items = storageWith("old");
  try {
    const response = meAnswer();
    const json = response.json.bind(response);
    response.json = async () => {
      renew(items, "new", "a");
      return json();
    };
    const onVerified = vi.fn();
    const page = createApi(undefined, { fetch: async () => response, actorId: "a", onVerified });
    await expect(page.updateMe({ avatar_seed: null })).rejects.toThrow("This sign-in has changed.");
    expect(onVerified).not.toHaveBeenCalled();

    const fresh = createApi(undefined, { fetch: async () => meAnswer(), actorId: "a", onVerified });
    await fresh.updateMe({ avatar_seed: null });
    expect(onVerified).toHaveBeenCalledWith("new", expect.objectContaining({ actor: expect.objectContaining({ id: "a" }) }));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("drops a download if someone else signs in while the browser reads it", async () => {
  const items = storageWith("old");
  try {
    const response = new Response("attachment");
    const read = response.blob.bind(response);
    response.blob = async () => {
      renew(items, "theirs", "b");
      return read();
    };
    const onSessionChanged = vi.fn();
    const page = createApi(undefined, { fetch: async () => response, actorId: "a", onSessionChanged });
    await expect(page.attachment("/api/attachments/id/file")).rejects.toThrow("This sign-in has changed.");
    expect(onSessionChanged).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
