/** Schemas of what a daemon and the server say to each other about `pier bg` processes, and of the owner's question. */

import { z } from "zod";

import { BACKGROUND_LIMITS, BACKGROUND_NAME_PATTERN, BACKGROUND_OUTCOMES, BACKGROUND_OUTPUT_LIMITS, BACKGROUND_WAKES_LIMITS, MAX_WAKE_REASON_LENGTH } from "../protocol/index.ts";

const processId = z.string().min(1).max(100);
const requestId = z.string().min(1).max(100);
const time = z.string().max(40);
const named = { id: processId, name: z.string().regex(BACKGROUND_NAME_PATTERN), agent_handle: z.string().min(1).max(40), started_at: time };
const wakeGrant = { wake_depth: z.number().int().min(1).max(1_000_000), set_seq: z.number().int().min(0) };
const endedProcess = {
  ...named,
  run_id: z.uuid(),
  outcome: z.enum(BACKGROUND_OUTCOMES),
  exit_code: z.number().int().nullable(),
  signal: z.string().max(40).nullable(),
  ended_at: time.nullable(),
};
const lineCount = z.number().int().min(1).max(BACKGROUND_OUTPUT_LIMITS.lines);

export const backgroundProcesses = z
  .array(
    z.object({
      ...named,
      run_id: z.uuid().optional(),
      command: z.array(z.string().max(BACKGROUND_LIMITS.argumentLength)).min(1).max(BACKGROUND_LIMITS.arguments),
      cwd: z.string().min(1).max(BACKGROUND_LIMITS.pathLength),
      pid: z.number().int().min(1),
      log_path: z.string().min(1).max(BACKGROUND_LIMITS.pathLength),
      wake: z.object(wakeGrant).optional(),
    }),
  )
  .max(200);

export const backgroundEnded = z.array(z.object(endedProcess)).max(200);

export const backgroundSnapshotSchema = z.object({ type: z.literal("bg:snapshot"), processes: backgroundProcesses, ended: backgroundEnded.optional() });

export const backgroundWakeRequestSchema = z.object({ type: z.literal("bg:wake_request"), request_id: requestId, run_id: z.uuid() });

export const backgroundWakeAnswerSchema = z.object({
  type: z.literal("bg:wake_answer"),
  request_id: requestId,
  grant: z.object(wakeGrant).nullable(),
  refused: z.string().max(2_000).nullable(),
});

export const backgroundWakesSchema = z.object({
  type: z.literal("bg:wakes"),
  wakes: z
    .array(
      z.object({
        ...endedProcess,
        ...wakeGrant,
        reason: z.string().min(1).max(MAX_WAKE_REASON_LENGTH),
        log_path: z.string().min(1).max(BACKGROUND_LIMITS.pathLength),
      }),
    )
    .max(BACKGROUND_WAKES_LIMITS.wakes),
});

export const backgroundWakesTakenSchema = z.object({ type: z.literal("bg:wakes_taken"), ids: z.array(processId).max(BACKGROUND_WAKES_LIMITS.wakes) });

export const backgroundOutputRequestSchema = z.object({ type: z.literal("bg:output_request"), request_id: requestId, id: processId, lines: lineCount });

export const backgroundOutputSchema = z.object({
  type: z.literal("bg:output"),
  request_id: requestId,
  output: z
    .object({
      // One more than the daemon's cut leaves room for the mark of a line it cut.
      lines: z.array(z.string().max(BACKGROUND_OUTPUT_LIMITS.lineLength + 1)).max(BACKGROUND_OUTPUT_LIMITS.lines),
      truncated: z.boolean(),
    })
    .nullable(),
});

/** `GET /api/background/:id/output?lines=<n>`. */
export const backgroundOutputQuerySchema = z.strictObject({ lines: z.coerce.number().pipe(lineCount).optional() });
