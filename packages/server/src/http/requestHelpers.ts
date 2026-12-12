/** What the routes of the API share in reading a request: `createApp` (app.ts) and each `serveX` beside it. */

import type { MiddlewareHandler } from "hono";

import type { Actor } from "../auth/tokens.ts";
import { InvalidRequestError } from "../errors.ts";

export type Env = { Variables: { actor: Actor } };

/** Preserve the authorization response before reading or validating a request body or query. */
export const beforeParsing = (check: (actor: Actor) => void): MiddlewareHandler<Env> => async (c, next) => {
  check(c.var.actor);
  await next();
};

export function jsonBody(request: { json(): Promise<unknown> }): Promise<unknown> {
  return request.json().catch(() => {
    throw new InvalidRequestError("The request body is not valid JSON.");
  });
}

export function valid<T>(parsed: { ok: true; value: T } | { ok: false; message: string }): T {
  if (!parsed.ok) throw new InvalidRequestError(parsed.message);
  return parsed.value;
}
