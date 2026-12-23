import type { ApiErrorCode } from "@pier/shared/protocol";

/** A request the server refused, or could not be asked. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  /** 0 when the server could not be reached. */
  readonly status: number;
  readonly code: ApiErrorCode;
  /** The whole answer, for refusals that carry more than a message, such as a Doc's conflicts. */
  readonly body: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class RequestTimeout extends ApiError {
  constructor() {
    super(0, "SERVER_UNREACHABLE", "The request timed out. Check for changes before trying again.");
  }
}

/** Keep the same deadline through reading the body. A browser may throw AbortError there even on a timeout. */
export async function withRequestDeadline<T>(work: (signal: AbortSignal) => Promise<T>, serverWaitMs?: number): Promise<T> {
  // For operations that wait for a machine, allow ten more seconds for the round trip.
  const signal = AbortSignal.timeout(serverWaitMs === undefined ? 30_000 : serverWaitMs + 10_000);
  try {
    return await work(signal);
  } catch (error) {
    if (signal.aborted) throw new RequestTimeout();
    throw error;
  }
}

export const isUnauthenticatedError = (error: unknown): boolean =>
  error instanceof ApiError && (error.code === "UNAUTHENTICATED" || error.status === 401);
