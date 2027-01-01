/** Schemas of the requests that manage computers, agents, channels and an agent's own wakes. */

import { z } from "zod";

import {
  AGENT_RUNTIMES,
  MAX_TASK_SLOTS,
  RUNTIME_CATALOG_LIMITS,
  type AddChannelMembersBody,
  type SetChannelGuideBody,
  type WatchBody,
  type ApprovePairingBody,
  type RunnerPauseBody,
  type CreateAgentBody,
  type CreateChannelBody,
  type RenameChannelBody,
  type UnarchiveChannelBody,
  type PairingClaimBody,
  type PairingStartBody,
  type UpdateRunnerBody,
  RUNNER_PAUSE_LIMITS,
  type MarkAllReadBody,
  type MarkReadBody,
  type PinChannelBody,
  type SetWakeBody,
  type DebugReportBody,
  INBOX_READ_KINDS,
  MAX_WAKE_REASON_LENGTH,
} from "../protocol/index.ts";

import { claudeAccountRefSchema } from "./claudeAccounts.ts";
import { nameSchema, idleStopMinutes } from "./fields.ts";

// --- Managing computers, agents and channels (protocol/manage.ts) ---

export const pairingStartBodySchema: z.ZodType<PairingStartBody> = z.strictObject({ machine: z.string().trim().min(1).max(200) });
export const pairingClaimBodySchema: z.ZodType<PairingClaimBody> = z.strictObject({
  pairing_id: z.uuid(),
  secret: z.string().min(1).max(200),
});
/** `POST /api/runner/pause` and `POST /api/runners/:id/pause`. The runner's daemon names its pause; an owner's is named for it. */
export const runnerPauseBodySchema: z.ZodType<RunnerPauseBody, unknown> = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(RUNNER_PAUSE_LIMITS.id)
    .regex(/^[A-Za-z0-9._:-]+$/)
    .optional(),
  reason: z.string().max(RUNNER_PAUSE_LIMITS.reason).optional(),
});

export const approvePairingBodySchema: z.ZodType<ApprovePairingBody, unknown> = z.strictObject({ name: nameSchema });

export const updateRunnerBodySchema: z.ZodType<UpdateRunnerBody, unknown> = z
  .strictObject({
    name: nameSchema.optional(),
    runtime_change: z.discriminatedUnion("enabled", [
      z.strictObject({ runtime: z.enum(AGENT_RUNTIMES), enabled: z.literal(true) }),
      z.strictObject({ runtime: z.enum(AGENT_RUNTIMES), enabled: z.literal(false), agents: z.array(nameSchema) }),
    ]).optional(),
    idle_stop_minutes: idleStopMinutes.nullable().optional(),
    claude_default_account: claudeAccountRefSchema.nullable().optional(),
    open: z.boolean().optional(),
    task_slots: z
      .number()
      .int("Give a whole number of Task slots.")
      .min(0, "Task slots cannot be negative; 0 stops new Task turns while leaving 1 slot per runtime for conversations.")
      .max(MAX_TASK_SLOTS, `At most ${MAX_TASK_SLOTS} Task slots per runtime may be set.`)
      .optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), { message: "Give a name, task_slots, idle_stop_minutes, runtime_change, claude_default_account or open." });

export const createAgentBodySchema: z.ZodType<CreateAgentBody, unknown> = z.strictObject({
  handle: nameSchema,
  runtime: z.enum(AGENT_RUNTIMES),
  model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).optional(),
  effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
  runner: z.string().min(1).max(100).optional(),
  channels: z.array(nameSchema).max(50).optional(),
});
export const createChannelBodySchema: z.ZodType<CreateChannelBody, unknown> = z.strictObject({
  name: nameSchema,
  private: z.boolean(),
  members: z.array(nameSchema).max(50).optional(),
});
export const renameChannelBodySchema: z.ZodType<RenameChannelBody, unknown> = z.strictObject({
  name: nameSchema,
});
export const unarchiveChannelBodySchema: z.ZodType<UnarchiveChannelBody, unknown> = z.strictObject({
  name: nameSchema.optional(),
});
export const channelsQuerySchema = z.strictObject({
  archived: z.enum(["include"]).optional(),
});
export const addChannelMembersBodySchema: z.ZodType<AddChannelMembersBody, unknown> = z.strictObject({
  handles: z.array(nameSchema).min(1).max(50),
});

export const setChannelGuideBodySchema: z.ZodType<SetChannelGuideBody, unknown> = z.strictObject({
  doc: z.string().trim().min(1).max(100).nullable(),
});
export const watchBodySchema: z.ZodType<WatchBody, unknown> = z.strictObject({
  handle: nameSchema.optional(),
  on: z.boolean(),
});

export const pinChannelBodySchema: z.ZodType<PinChannelBody, unknown> = z.strictObject({
  pinned: z.boolean(),
});

export const markReadBodySchema: z.ZodType<MarkReadBody> = z.strictObject({
  up_to_seq: z.number().int().min(0),
});

export const markAllReadBodySchema: z.ZodType<MarkAllReadBody> = z.strictObject({
  kind: z.enum(INBOX_READ_KINDS),
});

// --- An agent's own wake ---

export const setWakeBodySchema: z.ZodType<SetWakeBody> = z
  .strictObject({
    // How long at most is the server's to say: it is a setting there.
    in_seconds: z.number().int().min(1).max(1_000_000_000).optional(),
    // What a time may be is `parseWakeAt`'s to say, and the rule `parseEvery`'s, so that their messages reach the agent.
    due_at: z.string().trim().min(1).max(100).optional(),
    every: z.string().trim().min(1).max(100).optional(),
    reason: z.string().trim().min(1, "Say what to come back for.").max(MAX_WAKE_REASON_LENGTH),
  })
  .refine((body) => [body.in_seconds, body.due_at, body.every].filter((when) => when !== undefined).length === 1, {
    message: "Say one of: in how long to come back (in_seconds), at what time (due_at), or by which rule (every).",
  });
/** `POST /api/debug/report`. */
export const debugReportBodySchema: z.ZodType<DebugReportBody> = z.strictObject({ about: z.string().trim().min(1).max(300).optional() });
export const listWakesQuerySchema = z.strictObject({ conversation: z.string().trim().min(1).optional() });

/** `GET /api/debug/traces`: see `WakeTracesResponse`. */
export const wakeTracesQuerySchema = z.strictObject({
  agent: z.string().trim().min(1).max(100).optional(),
  conversation_id: z.uuid().optional(),
  run_id: z.uuid().optional(),
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
