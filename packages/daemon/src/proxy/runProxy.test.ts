import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect, type AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  READ_AT_HEADER,
  RUN_ID_HEADER,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_PARENT_FROM_SEQ_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
} from "@pier/shared/protocol";

import { startRunProxy, type RunProxy } from "./runProxy.ts";

const RUNNER_TOKEN = "pier_rnr_the-daemons-own";
const RUN_ID = "5e000000-0000-4000-8000-000000000001";
const CONVERSATION = "c0000000-0000-4000-8000-000000000000";

interface Received {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A stand-in for the Pier server that answers each request with the next canned response. */
async function fakeServer(...responses: { status: number; body: unknown }[]) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const next = responses.shift() ?? { status: 500, body: { error: { code: "INTERNAL", message: "unexpected" } } };
      response.writeHead(next.status, { "content-type": "application/json" });
      response.end(JSON.stringify(next.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

async function proxyTo(serverUrl: string): Promise<{ proxy: RunProxy; fenced: string[]; refused: string[] }> {
  const fenced: string[] = [];
  const refused: string[] = [];
  const proxy = await startRunProxy({
    serverUrl,
    runnerToken: RUNNER_TOKEN,
    onFenced: (runId) => fenced.push(runId),
    onRefused: (runId, code) => refused.push(`${runId} ${code}`),
  });
  cleanups.push(() => proxy.close());
  return { proxy, fenced, refused };
}

const call = (proxy: RunProxy, token: string, method: "GET" | "POST" | "PUT", path: string, body?: unknown) =>
  fetch(
    proxy.url + path,
    body === undefined
      ? { method, headers: { authorization: `Bearer ${token}` } }
      : {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );

const messageDto = (seq: number) => ({
  id: `m0000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  conversation_id: CONVERSATION,
  conv_seq: seq,
});
const pageOf = (seqs: number[], lastReadSeq: number, target = "#general") => ({
  status: 200,
  body: {
    conversation: { id: CONVERSATION, kind: target.startsWith("#") ? "channel" : "doc", name: "general", target },
    messages: seqs.map(messageDto),
    last_seq: 9,
    last_read_seq: lastReadSeq,
  },
});
const sent = { status: 201, body: { message: messageDto(10), replayed: false } };
const MESSAGES = "/api/conversations/%23general/messages";

describe("the Run proxy", () => {
  it("forwards a Run's request with the runner's credentials in place of the Run's", async () => {
    const server = await fakeServer({ status: 200, body: { entries: [] } });
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    const response = await call(proxy, runToken, "GET", "/api/inbox?x=1");

    expect([response.status, await response.json()]).toEqual([200, { entries: [] }]);
    expect(server.received).toHaveLength(1);
    expect(server.received[0]).toMatchObject({
      method: "GET",
      path: "/api/inbox?x=1",
      headers: { authorization: `Bearer ${RUNNER_TOKEN}`, [RUN_ID_HEADER]: RUN_ID },
    });
    expect(JSON.stringify(server.received[0]?.headers)).not.toContain(runToken);
  });

  it("serves only tokens it handed out, only while their Run is registered, and only the API", async () => {
    const server = await fakeServer();
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    expect((await call(proxy, RUNNER_TOKEN, "GET", "/api/inbox")).status).toBe(401);
    expect((await fetch(`${proxy.url}/api/inbox`)).status).toBe(401);
    expect((await call(proxy, runToken, "GET", "/daemon/connect")).status).toBe(404);
    proxy.forgetRun(RUN_ID);
    expect((await call(proxy, runToken, "GET", "/api/inbox")).status).toBe(401);

    expect(server.received).toEqual([]);
  });

  it("states no cursor for a conversation the Run has seen nothing of", async () => {
    const server = await fakeServer(sent);
    const { proxy } = await proxyTo(server.url);

    await call(proxy, proxy.registerRun(RUN_ID), "POST", MESSAGES, { content: "hello" });

    expect(server.received[0]?.headers).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);
    expect(server.received[0]?.headers).not.toHaveProperty(SEEN_MESSAGE_IDS_HEADER);
    expect(server.received[0]?.body).toBe('{"content":"hello"}');
  });

  it("states what the Run has read when it writes, keeping a page beyond a gap apart", async () => {
    const server = await fakeServer(pageOf([1, 2, 3], 3), pageOf([8, 9], 3), sent);
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", `${MESSAGES}?unread=true`);
    await call(proxy, runToken, "GET", `${MESSAGES}?limit=2`);
    await call(proxy, runToken, "POST", MESSAGES, { content: "replying" });

    expect(server.received[2]?.headers).toMatchObject({
      [SEEN_UP_TO_SEQ_HEADER]: "3",
      [SEEN_MESSAGE_IDS_HEADER]: `${messageDto(8).id},${messageDto(9).id}`,
    });
  });

  it("passes on which version of a Doc the Run was shown, and no other header of the Run's (T-1259)", async () => {
    const server = await fakeServer({ status: 200, body: { comments: [], unseen_comments: 0, comment_seq: 0 } });
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await fetch(`${proxy.url}/api/docs/D-3/comments`, {
      headers: { authorization: `Bearer ${runToken}`, [SEEN_DOC_VERSION_HEADER]: "4", [SEEN_DOC_STATUS_HEADER]: "settled", "x-other": "kept back" },
    });

    expect(server.received[0]?.headers).toMatchObject({ [SEEN_DOC_VERSION_HEADER]: "4", [SEEN_DOC_STATUS_HEADER]: "settled" });
    expect(server.received[0]?.headers).not.toHaveProperty("x-other");
  });

  it("dates a read by its own clock, which dates the end of the Run's turns, and not a write (T-1136)", async () => {
    const server = await fakeServer(pageOf([1, 2, 3], 3), sent);
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    const before = Date.now();
    await call(proxy, runToken, "GET", `${MESSAGES}?unread=true`);
    await call(proxy, runToken, "POST", MESSAGES, { content: "replying" });

    const readAt = server.received[0]?.headers[READ_AT_HEADER];
    expect(typeof readAt === "string" ? Date.parse(readAt) : Number.NaN).toBeGreaterThanOrEqual(before);
    expect(readAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(server.received[1]?.headers).not.toHaveProperty(READ_AT_HEADER);
  });

  it("states from where on the Run has seen the channel when it writes in a thread under it, and only then (T-1075)", async () => {
    const server = await fakeServer(pageOf([8, 9], 3), sent);
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", `${MESSAGES}?limit=2`);
    for (const target of ["#general:9", "#general:7", "#general"]) {
      await call(proxy, runToken, "POST", `/api/conversations/${encodeURIComponent(target)}/messages`, { content: "replying" });
    }

    expect(server.received[1]?.headers).toMatchObject({ [SEEN_PARENT_FROM_SEQ_HEADER]: "8" });
    expect(server.received[1]?.headers).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);
    for (const request of server.received.slice(2)) expect(request.headers).not.toHaveProperty(SEEN_PARENT_FROM_SEQ_HEADER);
  });

  it("states what the Run has read when it asks the owner in a message, as when it writes one (T-1027)", async () => {
    const server = await fakeServer(pageOf([1, 2, 3], 3), sent);
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", `${MESSAGES}?unread=true`);
    await call(proxy, runToken, "POST", "/api/conversations/%23general/requests", { action: { kind: "create_agent" } });

    expect(server.received[1]?.headers).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3" });
  });

  it("states what the Run has read of a Doc's conversation when it publishes comments there, and with no other request about the Doc (T-2183)", async () => {
    const server = await fakeServer(pageOf([1, 2, 3], 3, "D-12"));
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", "/api/conversations/D-12/messages?unread=true");
    await call(proxy, runToken, "POST", "/api/docs/D-12/comments", { reply_to: 7, body: "It is." });
    await call(proxy, runToken, "POST", "/api/docs/d-12/review", {});
    await call(proxy, runToken, "PUT", "/api/docs/D-12/content", { base_version: 1, content: "One.", publish_drafts: true });
    await call(proxy, runToken, "POST", "/api/docs/D-13/comments", { reply_to: 8, body: "It is." });
    await call(proxy, runToken, "POST", "/api/docs/D-12/edits", { edits: [] });
    await call(proxy, runToken, "GET", "/api/docs/D-12/comments");

    const [, ...asked] = server.received;
    for (const request of asked.slice(0, 3)) expect(request.headers).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3", [SEEN_MESSAGE_IDS_HEADER]: "" });
    expect(asked).toHaveLength(6);
    for (const request of asked.slice(3)) expect(request.headers).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);
  });

  it("counts what a refusal showed the Run as seen, so the held-back message can be sent", async () => {
    const refusal = {
      status: 409,
      body: {
        error: { code: "UNSEEN_MESSAGES", message: "…" },
        unseen: [messageDto(4)],
        unseen_truncated: false,
        seen_up_to_seq: 3,
      },
    };
    const server = await fakeServer(pageOf([1, 2, 3], 3), refusal, sent);
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", `${MESSAGES}?unread=true`);
    const refused = await call(proxy, runToken, "POST", MESSAGES, { content: "on it" });
    await call(proxy, runToken, "POST", MESSAGES, { content: "on it" });

    expect([refused.status, await refused.json()]).toEqual([409, refusal.body]);
    expect(server.received[2]?.headers).toMatchObject({
      [SEEN_UP_TO_SEQ_HEADER]: "3",
      [SEEN_MESSAGE_IDS_HEADER]: messageDto(4).id,
    });
  });

  it("holds an answer to a Task to what the Run has seen of its workroom, as it holds a send", async () => {
    const workroom = { ...pageOf([1, 2, 3], 3), body: { ...pageOf([1, 2, 3], 3).body, conversation: { id: CONVERSATION, kind: "task", name: null, target: "T-7" } } };
    const refusal = {
      status: 409,
      body: { error: { code: "UNSEEN_MESSAGES", message: "…" }, unseen: [messageDto(5)], unseen_truncated: false, seen_up_to_seq: 3 },
    };
    const server = await fakeServer(workroom, refusal, { status: 200, body: { task: {} } });
    const { proxy } = await proxyTo(server.url);
    const runToken = proxy.registerRun(RUN_ID);

    await call(proxy, runToken, "GET", "/api/conversations/T-7/messages?unread=true");
    const refused = await call(proxy, runToken, "POST", "/api/tasks/T-7/answer", { answer: "Sound." });
    await call(proxy, runToken, "POST", "/api/tasks/t-7/answer", { answer: "Sound." });

    expect(refused.status).toBe(409);
    expect(server.received[1]?.headers).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3", [SEEN_MESSAGE_IDS_HEADER]: "" });
    expect(server.received[2]?.headers).toMatchObject({ [SEEN_UP_TO_SEQ_HEADER]: "3", [SEEN_MESSAGE_IDS_HEADER]: messageDto(5).id });
  });

  it("keeps each Run's view of a conversation to itself", async () => {
    const server = await fakeServer(pageOf([1, 2, 3], 3), sent);
    const { proxy } = await proxyTo(server.url);
    const [reader, other] = [proxy.registerRun(RUN_ID), proxy.registerRun(RUN_ID.replace(/1$/, "2"))];

    await call(proxy, reader, "GET", MESSAGES);
    await call(proxy, other, "POST", MESSAGES, { content: "hello" });

    expect(server.received[1]?.headers).not.toHaveProperty(SEEN_UP_TO_SEQ_HEADER);
  });

  it("reports a fenced Run once and then answers for the server without asking it", async () => {
    const fencedAnswer = { status: 409, body: { error: { code: "LEASE_FENCED", message: "ended" } } };
    const server = await fakeServer(fencedAnswer, { status: 200, body: { entries: [] } });
    const { proxy, fenced } = await proxyTo(server.url);
    const [runToken, neighbour] = [proxy.registerRun(RUN_ID), proxy.registerRun(RUN_ID.replace(/1$/, "2"))];

    const first = await call(proxy, runToken, "GET", "/api/inbox");
    const second = await call(proxy, runToken, "POST", MESSAGES, { content: "still here" });

    expect([first.status, second.status]).toEqual([409, 409]);
    expect(await second.json()).toMatchObject({ error: { code: "LEASE_FENCED" } });
    expect(fenced).toEqual([RUN_ID]);
    expect(server.received).toHaveLength(1);

    // Its neighbour on the same machine carries on.
    expect((await call(proxy, neighbour, "GET", "/api/inbox")).status).toBe(200);
  });

  it("says so when the server cannot be reached", async () => {
    const { proxy, refused } = await proxyTo("http://127.0.0.1:9");

    const response = await call(proxy, proxy.registerRun(RUN_ID), "GET", "/api/inbox");

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "SERVER_UNREACHABLE" } });
    // Told by its code, for pier debug report.
    expect(refused).toEqual([`${RUN_ID} SERVER_UNREACHABLE`]);
  });

  it("says the server cannot be reached when it breaks off its answer to a write, so whoever sent it looks first (T-496)", async () => {
    // The server has done the write, then goes away before its answer is whole.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(201, { "content-type": "application/json", "content-length": "200" });
        response.write('{"wake":{');
        setTimeout(() => response.socket?.destroy(), 20);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const { proxy, refused } = await proxyTo(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const runToken = proxy.registerRun(RUN_ID);

    for (const path of ["/api/wakes", "/api/attachments?to=T-4&name=x.txt"]) {
      const response = await call(proxy, runToken, "POST", path, { in_seconds: 60 });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { code: "SERVER_UNREACHABLE", message: expect.stringContaining("broke off its answer") } });
    }
    expect(refused).toEqual([`${RUN_ID} SERVER_UNREACHABLE`]);
  });

  it("ends a read at the server when the Run's command has gone, but not a write or a read of messages (T-1718)", async () => {
    const ended: string[] = [];
    const asked: string[] = [];
    const server = createServer((request, response) => {
      const name = `${request.method} ${request.url}`;
      request.resume();
      asked.push(name);
      response.once("close", () => {
        if (!response.writableFinished) ended.push(name);
      });
      // Answers late, once the caller has long gone.
      setTimeout(() => response.end("{}"), 300);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const { proxy, refused } = await proxyTo(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const headers = { authorization: `Bearer ${proxy.registerRun(RUN_ID)}` };

    const requests = [["GET", "/api/search?q=deploy"], ["POST", "/api/wakes"], ["GET", `/api/conversations/${CONVERSATION}/messages`]] as const;
    for (const [method, path] of requests) {
      const caller = new AbortController();
      const response = fetch(proxy.url + path, { method, headers, signal: caller.signal });
      await vi.waitFor(() => expect(asked).toContain(`${method} ${path}`));
      caller.abort();
      await expect(response).rejects.toThrow();
    }
    await vi.waitFor(() => expect(ended).toEqual(["GET /api/search?q=deploy"]));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ended).toEqual(["GET /api/search?q=deploy"]);
    expect(refused).toEqual([]);
  });

  it("survives a download the server drops halfway, and ends that download", async () => {
    // The server starts a file, then goes away.
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
      response.write(Buffer.alloc(100));
      setTimeout(() => response.socket?.destroy(), 50);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const { proxy } = await proxyTo(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const runToken = proxy.registerRun(RUN_ID);

    const response = await call(proxy, runToken, "GET", "/api/attachments/a0000000-0000-4000-8000-000000000000/shot.png");
    await expect(response.arrayBuffer()).rejects.toThrow();

    // The proxy, and the daemon with it, still answers.
    expect((await call(proxy, "pier_run_not-one-of-ours", "GET", "/api/inbox")).status).toBe(401);
  });

  it("sends an attachment request only to the Pier server, even when the Run names another origin", async () => {
    const pier = await fakeServer({ status: 404, body: { error: { code: "ATTACHMENT_NOT_FOUND", message: "none" } } });
    const elsewhere = await fakeServer({ status: 200, body: {} });
    const { proxy } = await proxyTo(pier.url);
    const runToken = proxy.registerRun(RUN_ID);
    const { port } = new URL(proxy.url);

    // An absolute-form target, as a client talking to a forward proxy sends it.
    const status = await new Promise<number>((resolve, reject) => {
      const asked = httpRequest(
        { host: "127.0.0.1", port: Number(port), method: "GET", path: `${elsewhere.url}/api/attachments/a0000000-0000-4000-8000-000000000000/x.png`, headers: { authorization: `Bearer ${runToken}` } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      asked.on("error", reject);
      asked.end();
    });

    expect(status).toBe(404);
    expect(elsewhere.received).toEqual([]);
    expect(pier.received.map((received) => received.path)).toEqual(["/api/attachments/a0000000-0000-4000-8000-000000000000/x.png"]);
  });

  it("answers a request target that is no URL at all, and keeps serving", async () => {
    const pier = await fakeServer(sent);
    const { proxy } = await proxyTo(pier.url);
    const runToken = proxy.registerRun(RUN_ID);
    const { port } = new URL(proxy.url);

    const statusLine = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () => socket.end("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
      let answer = "";
      socket.on("data", (chunk) => (answer += chunk.toString()));
      socket.on("end", () => resolve(answer.split("\r\n")[0] ?? ""));
      socket.on("error", reject);
    });

    expect(statusLine).toBe("HTTP/1.1 500 Internal Server Error");
    expect((await call(proxy, runToken, "POST", MESSAGES, { content: "still here" })).status).toBe(201);
  });
});
