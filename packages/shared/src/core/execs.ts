/** Schemas of `pier exec` (protocol/execs.ts): what an agent asks, and the frames between the server and a daemon. */

import { z } from "zod";

import { EXEC_CODE_OUTCOMES, EXEC_LIMITS, type ExecRequestBody, type ExecStopBody } from "../protocol/index.ts";

import { claudeAccountRefSchema } from "./claudeAccounts.ts";
import { absolutePath } from "./fields.ts";

const ref = z.string().trim().min(1).max(200);

export const execRequestBodySchema: z.ZodType<ExecRequestBody> = z
  .strictObject({
    names: z.array(z.string().trim().min(1).max(EXEC_LIMITS.nameLength)).min(1).max(EXEC_LIMITS.names, `Call at most ${EXEC_LIMITS.names} models at once.`),
    ask: z.string().trim().min(1, "Say what they are to look at.").max(EXEC_LIMITS.askLength, `Ask in at most ${EXEC_LIMITS.askLength} characters; put the rest in a message or a Doc and name it with --with.`),
    with: z.array(ref).max(EXEC_LIMITS.with).optional(),
    follow: ref.optional(),
    repo: z.string().trim().min(1).max(4_000).optional(),
    commit: z.string().trim().min(1).max(200).optional(),
    pr: z.number().int().min(1).max(1_000_000_000).optional(),
    idempotency_key: z.string().trim().min(1).max(200).optional(),
  })
  .refine((body) => new Set(body.names).size === body.names.length, { message: "Name each model once." })
  .refine((body) => body.commit === undefined || body.pr === undefined, { message: "Pass either --commit or --pr, not both." });

export const execStopBodySchema: z.ZodType<ExecStopBody> = z.strictObject({ line: ref });

const requestId = z.string().min(1).max(100);
const commitId = z.string().regex(/^[0-9a-f]{40,64}$/);
const runtime = z.string().min(1).max(40);
const repoKey = z.string().min(1).max(500);

export const execCodeRequestFrameSchema = z.object({
  type: z.literal("exec:code_request"),
  request_id: requestId,
  runtimes: z.array(runtime).min(1).max(EXEC_LIMITS.names),
  repo: z.union([z.object({ name: z.string().min(1).max(4_000) }), z.object({ path: absolutePath })]),
  worktree_path: absolutePath.optional(),
  commit: z.string().min(1).max(200).optional(),
  pr: z.number().int().min(1).optional(),
  prior_commit: commitId.optional(),
});

export const execCodeFrameSchema = z.object({
  type: z.literal("exec:code"),
  request_id: requestId,
  outcome: z.enum(EXEC_CODE_OUTCOMES),
  reason: z.string().max(2_000).optional(),
  repo_key: repoKey.optional(),
  repo_path: absolutePath.optional(),
  commit: commitId.optional(),
  uncommitted: z.number().int().min(0).optional(),
  prior_found: z.boolean().optional(),
  changed_files: z.array(z.string().max(4_000)).max(EXEC_LIMITS.changedFiles).optional(),
});

export const execStartFrameSchema = z.object({
  type: z.literal("exec:start"),
  panel_run_id: z.uuid(),
  panel_id: z.uuid(),
  runtime,
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(40).optional(),
  claude_account: claudeAccountRefSchema.optional(),
  prompt: z.string().min(1).max(EXEC_LIMITS.promptLength),
  files: z.array(z.object({ name: z.string().regex(/^[\w.-]+$/).max(200), text: z.string() })).max(EXEC_LIMITS.files),
  pictures: z.array(z.object({ id: z.uuid(), name: z.string().min(1).max(500), mime: z.string().min(1).max(100) })).max(EXEC_LIMITS.pictures),
  code: z.object({ repo_path: absolutePath, repo_key: repoKey, commit: commitId, prior_commit: commitId.optional() }).optional(),
  timeout_ms: z.number().int().min(1_000).max(EXEC_LIMITS.runMs),
});
