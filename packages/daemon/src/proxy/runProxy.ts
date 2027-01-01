/**
 * The loopback proxy between the processes of a Run and the Pier server.
 *
 * A Run's process gets a token that works only here. The proxy swaps it for the
 * runner token, which never enters the Run's environment, says which Run is
 * asking, and attaches what that Run has seen so the server's Freshness Gate can
 * judge its writes. It is also where a fenced Run is noticed first.
 *
 * The server knows the caller by the runner token and `X-Pier-Run-Id` (`RUN_ID_HEADER`), and checks the Run's status
 * inside the business write's transaction (docs/DESIGN.md §6 item 4). When it answers `409 LEASE_FENCED`, the proxy
 * marks the Run fenced and has it stopped (`onFenced`).
 *
 * Requests under `/local/` are not forwarded: they ask for something on this
 * machine, which the daemon does itself (`RunProxyOptions.onLocal`).
 * Attachments pass through as they are, in both directions: files, not JSON.
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  ATTACHMENTS_PATH,
  READ_AT_HEADER,
  RUN_ID_HEADER,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_PARENT_FROM_SEQ_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type ApiErrorCode,
  type ApiErrorResponse,
  type DeliveredMessages,
  type ReadMessagesResponse,
  type SendMessageResponse,
  type UnseenMessagesResponse,
} from "@pier/shared/protocol";

import { SeenCursors } from "./seenCursors.ts";

export interface RunProxyOptions {
  /** Base URL of the Pier server, such as `http://127.0.0.1:3000`. */
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** Called once per Run, when the server says the Run is no longer live. The Run's processes must be stopped. */
  readonly onFenced: (runId: string) => void;
  /** Called each time a Run has read messages of a conversation, as `pier read` does. */
  readonly onRead?: (runId: string) => void;
  /** Told of each refusal the server, or the proxy for want of the server, gives a request of a Run's, by its code. */
  readonly onRefused?: (runId: string, code: string) => void;
  /** Answers a Run's request under `/local/`. Without it there are no such routes. */
  readonly onLocal?: (request: LocalRequest) => Promise<ProxyAnswer>;
}

export interface ProxyAnswer {
  readonly status: number;
  /** JSON text. */
  readonly body: string;
}

/** A Run's request for something on this machine. */
export interface LocalRequest {
  readonly runId: string;
  /** The path asked for, such as `/local/task/workspace`. */
  readonly path: string;
  /** The request's JSON body; undefined when it had none or it was not JSON. */
  readonly body: unknown;
  /** Asks the server as the Run, like any request the Run makes itself. A refusal for being fenced stops the Run. */
  readonly asRun: (method: "POST" | "PUT", path: string, body: unknown) => Promise<ProxyAnswer>;
}

export interface RunProxy {
  /** `http://127.0.0.1:<port>`: what a Run gets as `PIER_PROXY_URL`. */
  readonly url: string;
  /** Lets the Run use the proxy and returns its token, which only the Run's `authorization` file holds (runs/runDirectory.ts). */
  registerRun(runId: string): string;
  /** The server handed the Run these messages directly; they count as seen when the Run next writes. */
  recordDelivered(runId: string, delivered: readonly DeliveredMessages[]): void;
  /**
   * Asks the server as the Run, for the daemon itself, such as to record the worktree it made before the Run's
   * session starts. A refusal for being fenced is told to `onFenced` like any other. Unregistered: 401.
   */
  asRun(runId: string, method: "POST" | "PUT", path: string, body: unknown): Promise<ProxyAnswer>;
  /** Forgets the Run and everything it has seen; its token stops working. */
  forgetRun(runId: string): void;
  close(): Promise<void>;
}

interface RegisteredRun {
  readonly id: string;
  readonly seen: SeenCursors;
  fenced: boolean;
}

const MAX_BODY_BYTES = 1_000_000;
/** What a download keeps of the server's answer: how to save it, and that it must never be shown as a page. */
const PASSED_HEADERS = ["content-type", "content-length", "content-disposition", "x-content-type-options", "content-security-policy", "cache-control"];
/** A send, and a request to the owner asked in a message (T-1027), which the Freshness Gate holds as it holds a send. */
const MESSAGES_PATH = /^\/api\/conversations\/([^/]+)\/(?:messages|requests)$/;
/** An answer to what a Task asks is held, like a send, to what the Run has seen of the Task's workroom, `T-42`. */
const TASK_ANSWER_PATH = /^\/api\/tasks\/(T-\d+)\/answer$/i;

/** Comments published on a Doc, alone or with its text, say what the Run has seen of the Doc's conversation, `D-12`, as a send does. */
const DOC_COMMENTS_PATH = /^\/api\/docs\/(D-\d+)\/(?:comments|review|content)$/i;

/** The JSON in `text`, or undefined when there is none. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** An answer with `body` as its JSON. */
export const json = (status: number, body: unknown): ProxyAnswer => ({ status, body: JSON.stringify(body) });
const errorBody = (code: ApiErrorCode, message: string): ApiErrorResponse => ({ error: { code, message } });
/**
 * The server began to answer and went away before the answer was whole: what it did is as unknown as when it cannot be
 * reached, and is said with the same code, so that `pier` tells a write's caller to look before trying again (T-496).
 */
const brokenOff = (serverUrl: string): ProxyAnswer => json(502, errorBody("SERVER_UNREACHABLE", `The Pier server at ${serverUrl} broke off its answer.`));
const FENCED = errorBody("LEASE_FENCED", "This Run is no longer live. Stop working: nothing further from it will be accepted.");

export async function startRunProxy(options: RunProxyOptions): Promise<RunProxy> {
  const runsByToken = new Map<string, RegisteredRun>();

  /** Sends the server a request as the Run, and notices when the answer says the Run is over. */
  const forward = async (
    run: RegisteredRun,
    method: string,
    path: string,
    body: Buffer,
    headers: Record<string, string>,
    left?: AbortSignal,
  ): Promise<ProxyAnswer & { readonly answer?: unknown }> => {
    let upstream: Response;
    try {
      upstream = await fetch(new URL(path, options.serverUrl), {
        method,
        headers: { authorization: `Bearer ${options.runnerToken}`, [RUN_ID_HEADER]: run.id, ...headers },
        body: body.length === 0 ? null : body,
        ...(left === undefined ? {} : { signal: left }),
      });
    } catch {
      return json(502, errorBody("SERVER_UNREACHABLE", `The Pier server at ${options.serverUrl} cannot be reached.`));
    }
    let text: string;
    try {
      text = await upstream.text();
    } catch {
      return brokenOff(options.serverUrl);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      return { status: upstream.status, body: text };
    }
    if (upstream.status === 409 && (answer as Partial<ApiErrorResponse> | null)?.error?.code === "LEASE_FENCED") {
      run.fenced = true;
      options.onFenced(run.id);
    }
    return { status: upstream.status, body: text, answer };
  };

  /** The Run the request's token belongs to, or the answer to give when there is none or it is over. */
  const runOf = (request: IncomingMessage): RegisteredRun | ProxyAnswer => {
    const token = /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    const run = token === undefined ? undefined : runsByToken.get(token);
    if (run === undefined) return json(401, errorBody("UNAUTHENTICATED", "This token belongs to no Run on this machine."));
    return run.fenced ? json(409, FENCED) : run;
  };

  /** `left` aborts when the Run's command goes away before it has its answer. */
  const handle = async (request: IncomingMessage, left: AbortSignal): Promise<ProxyAnswer> => {
    const run = runOf(request);
    if ("status" in run) return run;

    const url = new URL(request.url ?? "/", "http://proxy.invalid");
    const local = url.pathname.startsWith("/local/") && request.method === "POST" ? options.onLocal : undefined;
    if (!url.pathname.startsWith("/api/") && local === undefined) {
      return json(404, errorBody("NOT_FOUND", `No route for ${request.method} ${url.pathname}.`));
    }
    const body = await readBody(request);
    if (body === undefined) return json(400, errorBody("INVALID_REQUEST", "The request body is too large."));

    if (local !== undefined) {
      let asked: unknown;
      try {
        asked = JSON.parse(body.toString("utf8"));
      } catch {
        asked = undefined;
      }
      return local({
        runId: run.id,
        path: url.pathname,
        body: asked,
        asRun: async (method, path, content) => {
          const { status, body: text } = await forward(run, method, path, Buffer.from(JSON.stringify(content)), {
            "content-type": "application/json",
          });
          return { status, body: text };
        },
      });
    }

    const encodedTarget = MESSAGES_PATH.exec(url.pathname)?.[1];
    const answered = TASK_ANSWER_PATH.exec(url.pathname)?.[1]?.toUpperCase();
    const target = encodedTarget === undefined ? answered : decodeURIComponent(encodedTarget);
    const commented = request.method === "POST" || request.method === "PUT" ? DOC_COMMENTS_PATH.exec(url.pathname)?.[1]?.toUpperCase() : undefined;
    const spokenIn = commented ?? (request.method === "POST" ? target : undefined);
    const cursor = spokenIn === undefined ? undefined : run.seen.cursorFor(spokenIn);
    const parentSeenFrom = request.method === "POST" && encodedTarget !== undefined && target !== undefined ? run.seen.parentSeenFrom(target) : undefined;

    // A read nobody waits for any more ends at the server too, which stops a search (T-1718). Not a write, which may be
    // done already, nor a read of messages, which moves the Run's cursor.
    const mayEnd = request.method === "GET" && target === undefined ? left : undefined;
    const { status, body: text, answer } = await forward(run, request.method ?? "GET", url.pathname + url.search, body, {
      ...(request.headers["content-type"] === undefined ? {} : { "content-type": request.headers["content-type"] }),
      // Which version of a Doc `pier doc show` showed, as its page says it too (T-1259).
      ...pick(request.headers, [SEEN_DOC_VERSION_HEADER, SEEN_DOC_STATUS_HEADER]),
      ...(cursor === undefined
        ? {}
        : {
            [SEEN_UP_TO_SEQ_HEADER]: String(cursor.upToSeq),
            [SEEN_MESSAGE_IDS_HEADER]: cursor.messageIds.join(","),
          }),
      ...(parentSeenFrom === undefined ? {} : { [SEEN_PARENT_FROM_SEQ_HEADER]: String(parentSeenFrom) }),
      // Dated by the clock the end of the Run's turn is dated by: the server compares the two.
      ...(request.method === "GET" && encodedTarget !== undefined ? { [READ_AT_HEADER]: new Date().toISOString() } : {}),
    }, mayEnd);
    if (status >= 400 && mayEnd?.aborted !== true) {
      // A refusal the proxy made itself, such as for want of the server, carries no parsed answer.
      const code = ((answer ?? parsedJson(text)) as Partial<ApiErrorResponse> | undefined)?.error?.code;
      options.onRefused?.(run.id, typeof code === "string" ? code : `http_${status}`);
    }
    if (answer === undefined || run.fenced || target === undefined) return { status, body: text };

    if (request.method === "GET" && status === 200) {
      run.seen.recordRead(target, answer as ReadMessagesResponse);
      options.onRead?.(run.id);
    } else if (request.method === "POST" && status >= 200 && status < 300) {
      if (answered === undefined) run.seen.recordSent(target, (answer as SendMessageResponse).message);
    } else if (request.method === "POST" && (answer as Partial<ApiErrorResponse> | null)?.error?.code === "UNSEEN_MESSAGES") {
      run.seen.recordRefusal(target, answer as UnseenMessagesResponse);
    }
    return { status, body: text };
  };

  /**
   * An upload or a download of an attachment, streamed through without reading
   * it: the server judges its size. The answer to an upload, and a refusal, are
   * JSON and looked at like any other, so a fenced Run is still noticed; a file
   * downloaded is passed on as it is, whatever its type, JSON included.
   */
  const passThrough = async (request: IncomingMessage, response: ServerResponse): Promise<ProxyAnswer | undefined> => {
    const run = runOf(request);
    if ("status" in run) return run;
    const sends = request.method !== "GET" && request.method !== "HEAD";
    let upstream: Response;
    try {
      // Only the path and query are the Run's to choose: an absolute-form target (`GET http://elsewhere/...`)
      // must not move the request, and the runner token with it, to another origin.
      const asked = new URL(request.url ?? "/", "http://proxy.invalid");
      upstream = await fetch(new URL(asked.pathname + asked.search, options.serverUrl), {
        method: request.method ?? "GET",
        headers: {
          authorization: `Bearer ${options.runnerToken}`,
          [RUN_ID_HEADER]: run.id,
          ...pick(request.headers, ["content-type", "content-length"]),
        },
        ...(sends ? { body: Readable.toWeb(request) as ReadableStream, duplex: "half" } : {}),
      } as RequestInit);
    } catch {
      return json(502, errorBody("SERVER_UNREACHABLE", `The Pier server at ${options.serverUrl} cannot be reached.`));
    }
    const isAnswer = sends || !upstream.ok;
    if (isAnswer && upstream.headers.get("content-type")?.startsWith("application/json") === true) {
      let text: string;
      try {
        text = await upstream.text();
      } catch {
        return brokenOff(options.serverUrl);
      }
      if (upstream.status === 409 && text.includes('"LEASE_FENCED"')) {
        run.fenced = true;
        options.onFenced(run.id);
      }
      return { status: upstream.status, body: text };
    }
    const headers: Record<string, string> = {};
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    response.writeHead(upstream.status, headers);
    if (upstream.body === null) {
      response.end();
    } else {
      // A server that goes away halfway ends this download, not the daemon: pipeline destroys both streams.
      pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), response).catch(() => response.destroy());
    }
    return undefined;
  };

  const server = createServer((request, response: ServerResponse) => {
    const caller = new AbortController();
    response.once("close", () => {
      if (!response.writableFinished) caller.abort();
    });
    // Inside the promise, so a target that is no URL at all is answered as a failure rather than ending the daemon.
    (async () => {
      const path = new URL(request.url ?? "/", "http://proxy.invalid").pathname;
      const attachment = path === ATTACHMENTS_PATH || path.startsWith(`${ATTACHMENTS_PATH}/`);
      return attachment ? passThrough(request, response) : handle(request, caller.signal);
    })()
      .catch((error: unknown): ProxyAnswer => {
        console.error("Run proxy failed to handle a request:", error);
        return json(500, errorBody("INTERNAL", "The daemon failed to handle the request."));
      })
      .then((answer) => {
        if (answer === undefined) return;
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(answer.body);
      });
  });
  // Loopback only, on a port the system picks.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    registerRun(runId) {
      const token = `pier_run_${randomBytes(32).toString("base64url")}`;
      runsByToken.set(token, { id: runId, seen: new SeenCursors(), fenced: false });
      return token;
    },
    recordDelivered(runId, delivered) {
      for (const run of runsByToken.values()) {
        if (run.id === runId) delivered.forEach((messages) => run.seen.recordDelivered(messages));
      }
    },
    async asRun(runId, method, path, content) {
      const run = [...runsByToken.values()].find((registered) => registered.id === runId);
      if (run === undefined) return json(401, errorBody("UNAUTHENTICATED", "No Run on this machine has that id."));
      if (run.fenced) return json(409, FENCED);
      const { status, body } = await forward(run, method, path, Buffer.from(JSON.stringify(content)), { "content-type": "application/json" });
      return { status, body };
    },
    forgetRun(runId) {
      for (const [token, run] of runsByToken) {
        if (run.id === runId) runsByToken.delete(token);
      }
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      }),
  };
}

function pick(headers: IncomingMessage["headers"], names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) => {
    const value = headers[name];
    return typeof value === "string" ? [[name, value]] : [];
  }));
}

/** The request body, or undefined when it is larger than a message can be. */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
