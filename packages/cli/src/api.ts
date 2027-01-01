import type { ApiErrorCode, ApiErrorResponse } from "@pier/shared/protocol";

import { keyMissing, runToken } from "./runAuthorization.ts";

/** The server answered with an error status. `body` is the whole response, for errors that carry more than a message. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: ApiErrorCode | undefined;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    const error = (body as Partial<ApiErrorResponse> | null)?.error;
    super(error?.message ?? `The server answered ${status}.`);
    this.status = status;
    this.code = error?.code;
    this.body = body;
  }
}

/**
 * Requests that would change something and got no answer: the connection broke after they were sent, the daemon's
 * proxy lost the server, a gateway gave up waiting, or a success came back unreadable. They may have been done or not (T-496), so `main` says to look
 * before trying again. A refusal with Pier's reason is an answer, and a request that never left is not one of them.
 */
const answersLost = new WeakSet<Error>();

/** Whether `error` is a write's answer that was lost, so that the write may have been done. */
export const answerLost = (error: unknown): boolean => error instanceof Error && answersLost.has(error);

/** Sends a request that carries a key of its own (`idempotency_key`) once more when its answer was lost: done twice, it is done once. */
export async function postAgainIfLost<T>(client: Client, path: string, body: { readonly idempotency_key?: string | undefined }): Promise<T> {
  try {
    return await client.post<T>(path, body);
  } catch (error) {
    if (!answerLost(error)) throw error;
    return client.post<T>(path, body);
  }
}

/** Connecting failed: nothing was sent, so nothing was done. */
const NEVER_SENT = new Set(["ERR_INVALID_URL", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

const lost = <E extends Error>(error: E, method: string): E => {
  if (method !== "GET") answersLost.add(error);
  return error;
};

/** Something the person or agent at the keyboard can fix: a wrong argument or missing configuration. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export interface Client {
  /** `headers`: only those the daemon's proxy passes on reach the server from a Run (daemon proxy/runProxy.ts). */
  get<T>(path: string, headers?: Readonly<Record<string, string>>): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  /** Sends the bytes as the body, of the given type; the answer is JSON. */
  upload<T>(path: string, bytes: Uint8Array, type: string): Promise<T>;
  /** The bytes of a file, and the name the server gives it. */
  download(path: string): Promise<{ readonly bytes: Uint8Array; readonly filename: string | undefined }>;
}

/**
 * Inside a Run, the daemon's loopback proxy is the only way out: it holds the real
 * credentials and the Run holds a token that works nowhere else. Outside a Run, a
 * person talks to the server with their own token.
 */
export function connect(env: NodeJS.ProcessEnv): Client {
  const inRun = env.PIER_PROXY_URL !== undefined;
  const baseUrl = (inRun ? env.PIER_PROXY_URL : env.PIER_URL) ?? "http://127.0.0.1:3000";
  const token = inRun ? runToken(env) : env.PIER_TOKEN;
  if (token === undefined || token === "") {
    throw new UsageError(
      inRun
        ? keyMissing(env)
        : "PIER_TOKEN is not set. Export the API token that `pier-server bootstrap` printed.",
    );
  }

  type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  const send = async (
    method: Method,
    path: string,
    body?: { type: string; content: string | Uint8Array },
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Response> => {
    try {
      return await fetch(
        new URL(path, baseUrl),
        body === undefined
          ? { method, headers: { ...headers, authorization: `Bearer ${token}` } }
          : { method, headers: { ...headers, authorization: `Bearer ${token}`, "content-type": body.type }, body: body.content },
      );
    } catch (cause) {
      const error = new Error(`Cannot reach Pier at ${baseUrl}. Is ${inRun ? "the daemon" : "the server"} running?`, { cause });
      const failed = cause as { code?: unknown; cause?: { code?: unknown } } | null;
      const code = failed?.cause?.code ?? failed?.code;
      throw typeof code === "string" && NEVER_SENT.has(code) ? error : lost(error, method);
    }
  };
  const answer = async <T>(response: Response, method: Method): Promise<T> => {
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw lost(new Error(`Pier at ${baseUrl} answered ${response.status}, and the answer broke off.`, { cause }), method);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const error = new Error(`Pier at ${baseUrl} answered ${response.status} with something that is not JSON.`);
      // A gateway's page, or a success cut short: the request may have been done.
      throw response.ok || response.status >= 500 ? lost(error, method) : error;
    }
    if (!response.ok) {
      const error = new ApiError(response.status, parsed);
      throw error.code === "SERVER_UNREACHABLE" || (error.code === undefined && response.status >= 500) ? lost(error, method) : error;
    }
    return parsed as T;
  };
  const request = async <T>(method: Method, path: string, body?: unknown): Promise<T> =>
    answer<T>(await send(method, path, body === undefined ? undefined : { type: "application/json", content: JSON.stringify(body) }), method);

  return {
    get: async (path, headers) => answer(await send("GET", path, undefined, headers), "GET"),
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
    put: (path, body) => request("PUT", path, body),
    delete: (path) => request("DELETE", path),
    upload: async (path, bytes, type) => answer(await send("POST", path, { type, content: bytes }), "POST"),
    download: async (path) => {
      const response = await send("GET", path);
      // An error is JSON; a file, whatever its type, is not an error.
      if (!response.ok) await answer(response, "GET");
      const disposition = response.headers.get("content-disposition") ?? "";
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      return { bytes: new Uint8Array(await response.arrayBuffer()), filename: encoded === undefined ? undefined : decodeURIComponent(encoded) };
    },
  };
}
