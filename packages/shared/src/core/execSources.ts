/** What a computer says of running a runtime for `pier exec` (protocol/execs.ts), in that runtime's catalog. */

import { z } from "zod";

import { EXEC_SOURCES_LIMIT, MAX_TASK_LABEL_VALUE_LENGTH } from "../protocol/index.ts";

/** Read leniently: an odd list costs the computer that runtime for `pier exec`, not its lists of models. */
export const runtimeExecSchema = z
  .object({
    sources: z
      .array(
        z.object({
          repo: z.string().min(1).max(MAX_TASK_LABEL_VALUE_LENGTH),
          key: z.string().min(1).max(500),
          channels: z.array(z.string().regex(/^#./).max(200)).max(100),
        }),
      )
      .max(EXEC_SOURCES_LIMIT)
      .optional(),
  })
  .optional()
  .catch(undefined);
