/** Running a schema over untrusted input. */

import { z } from "zod";

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

/** Validates untrusted input, and on failure says what is wrong in words a caller can act on. */
export function parseWith<S extends z.ZodType>(schema: S, input: unknown): Parsed<z.output<S>> {
  const result = schema.safeParse(input);
  return result.success ? { ok: true, value: result.data } : { ok: false, message: z.prettifyError(result.error) };
}

/** Reads one WebSocket message as a frame, or says why it is not one. */
export function parseFrame<S extends z.ZodType>(schema: S, data: string): Parsed<z.output<S>> {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return { ok: false, message: "The message is not JSON." };
  }
  return parseWith(schema, json);
}
