/** Fields that more than one file of `core` validates the same way. `index.ts` does not re-export them. */

import { z } from "zod";

import {
  MAX_IDLE_STOP_MINUTES,
  HANDLE_PATTERN,
  MAX_PATH_LENGTH,
} from "../protocol/index.ts";

/** A handle or a channel name, with or without its `@` or `#`. */
export const nameSchema = z
  .string()
  .trim()
  .transform((name) => name.replace(/^[@#]/, ""))
  .pipe(z.string().regex(HANDLE_PATTERN, 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.'));

export const idleStopMinutes = z.number().int().min(0).max(MAX_IDLE_STOP_MINUTES);

/** A path on the daemon's machine, as the daemon resolved it. */
export const absolutePath = z.string().min(1).max(MAX_PATH_LENGTH).startsWith("/", "Give an absolute path");
