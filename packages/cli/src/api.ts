import type { ApiErrorCode, ApiErrorResponse } from "@pier/shared/protocol";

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

/** Something the person or agent at the keyboard can fix: a wrong argument or missing configuration. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

export interface Client {
  get<T>(path: string): Promise<T>;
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
  const token = inRun ? env.PIER_RUN_TOKEN : env.PIER_TOKEN;
  if (token === undefined || token === "") {
    throw new UsageError(
      inRun
        ? "PIER_RUN_TOKEN is not set. Inside a Run the daemon provides it; do not unset it."
        : "PIER_TOKEN is not set. Export the API token that `pier-server bootstrap` printed.",
    );
  }

  const send = async (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: { type: string; content: string | Uint8Array }): Promise<Response> => {
    try {
      return await fetch(
        new URL(path, baseUrl),
        body === undefined
          ? { method, headers: { authorization: `Bearer ${token}` } }
          : { method, headers: { authorization: `Bearer ${token}`, "content-type": body.type }, body: body.content },
      );
    } catch (cause) {
      throw new Error(`Cannot reach Pier at ${baseUrl}. Is ${inRun ? "the daemon" : "the server"} running?`, { cause });
    }
  };
  const answer = async <T>(response: Response): Promise<T> => {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Pier at ${baseUrl} answered ${response.status} with something that is not JSON.`);
    }
    if (!response.ok) throw new ApiError(response.status, parsed);
    return parsed as T;
  };
  const request = async <T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> =>
    answer<T>(await send(method, path, body === undefined ? undefined : { type: "application/json", content: JSON.stringify(body) }));

  return {
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
    put: (path, body) => request("PUT", path, body),
    delete: (path) => request("DELETE", path),
    upload: async (path, bytes, type) => answer(await send("POST", path, { type, content: bytes })),
    download: async (path) => {
      const response = await send("GET", path);
      // An error is JSON; a file, whatever its type, is not an error.
      if (!response.ok) await answer(response);
      const disposition = response.headers.get("content-disposition") ?? "";
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      return { bytes: new Uint8Array(await response.arrayBuffer()), filename: encoded === undefined ? undefined : decodeURIComponent(encoded) };
    },
  };
}
