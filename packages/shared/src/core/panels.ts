/** Zod schemas and strict JSON Schemas for isolated `task review` panels (T-1229). */

import { z } from "zod";

import {
  CACHE_COUNTS,
  MAX_RUN_ACTIVITY_LENGTH,
  MODEL_USAGE_LIMIT,
  PANEL_ANSWER_OUTCOMES,
  PANEL_FINDING_BASES,
  PANEL_KINDS,
  PANEL_LIMITS,
  PANEL_MAX_WAIT_SECONDS,
  REVIEW_MATERIAL_OUTCOMES,
  TASK_REF_PATTERN,
  type TaskReviewRequestBody,
} from "../protocol/index.ts";

import { claudeAccountRefSchema } from "./claudeAccounts.ts";
import { absolutePath } from "./fields.ts";

export const taskReviewRequestBodySchema: z.ZodType<TaskReviewRequestBody> = z
  .strictObject({
    plan: z.string().trim().min(1).max(200).optional(),
    repo: z.string().trim().min(1).max(4_000).optional(),
    commit: z.string().trim().min(1).max(200).optional(),
    pr: z.number().int().min(1).max(1_000_000_000).optional(),
    idempotency_key: z.string().trim().min(1).max(200).optional(),
  })
  .refine(
    (body) => body.plan === undefined || (body.repo === undefined && body.commit === undefined && body.pr === undefined),
    { message: "Review either a plan (--plan) or code (--repo/--commit/--pr), not both at once." },
  )
  .refine(
    (body) => !(body.commit !== undefined && body.pr !== undefined),
    { message: "Pass either --commit or --pr, not both." },
  );

export const panelWaitQuerySchema = z.strictObject({
  wait: z.coerce.number().int().min(0).max(PANEL_MAX_WAIT_SECONDS).optional(),
});

/** What the reviewer says of a finding that breaks nothing the Task, the base, a rule or safety calls for (T-1595). */
export const REVIEW_NO_BASIS = "none";

/** Strict JSON Schema passed via `SessionOptions.outputSchema` to both Claude and Codex for `pier task review`. */
export const REVIEW_OUTPUT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "body", "prior_findings", "new_findings"],
  properties: {
    verdict: {
      type: "string",
      enum: ["pass", "findings"],
      description: "Use 'pass' only when zero prior findings remain open and every new finding, if any, has basis 'none'; otherwise 'findings'.",
    },
    summary: {
      type: "string",
      description: "One-line review conclusion.",
    },
    body: {
      type: "string",
      description: "Concise Markdown analysis citing exact locations from the provided static material.",
    },
    prior_findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "status", "evidence"],
        properties: {
          id: { type: "string", description: "Exact prior finding id, such as F1." },
          status: { type: "string", enum: ["open", "resolved"] },
          evidence: {
            type: "string",
            description: "Exact evidence from the provided plan or diff proving why it is resolved or still open.",
          },
        },
      },
    },
    new_findings: {
      type: "array",
      description: `At most ${PANEL_LIMITS.maxFindings}: the most serious first, those with basis '${REVIEW_NO_BASIS}' last. Any beyond that are lost.`,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["basis", "citation", "summary", "repro"],
        properties: {
          basis: {
            type: "string",
            enum: [...PANEL_FINDING_BASES, REVIEW_NO_BASIS],
            description: "What the finding rests on, as the instructions define it; 'none' is recorded and does not block.",
          },
          citation: {
            type: "string",
            description: "The sentence quoted, or the exact location, that the basis rests on; for 'none', where the matter is.",
          },
          summary: { type: "string", description: "Concrete defect, race, boundary failure, or counterexample." },
          repro: {
            type: ["string", "null"],
            description: "Reproduction seed, command, input, or scenario if applicable; otherwise null.",
          },
        },
      },
    },
  },
} as const;

export const reviewModelOutputSchema = z.object({
  verdict: z.enum(["pass", "findings"]),
  summary: z.string().trim().min(1).max(PANEL_LIMITS.summaryLength),
  body: z.string().trim().min(1).max(PANEL_LIMITS.bodyLength),
  prior_findings: z
    .array(
      z.object({
        id: z.string().trim().regex(/^F[1-9]\d{0,4}$/),
        status: z.enum(["open", "resolved"]),
        evidence: z.string().trim().max(PANEL_LIMITS.findingEvidenceLength),
      }),
    )
    .max(PANEL_LIMITS.maxFindings * 2),
  new_findings: z
    .array(
      z.object({
        summary: z.string().trim().min(1).max(PANEL_LIMITS.findingSummaryLength),
        repro: z.string().trim().max(PANEL_LIMITS.findingReproLength).nullable(),
        // Never a reason to lose the whole round: a finding without a proper basis counts as blocking (findings.ts).
        basis: z.string().trim().catch(""),
        citation: z.string().trim().catch(""),
      }),
    )
    .max(PANEL_LIMITS.maxFindings),
});
export type ReviewModelOutput = z.infer<typeof reviewModelOutputSchema>;

// --- Daemon <-> Server frame schemas ---

const panelId = z.uuid();
const panelRunId = z.uuid();
const requestId = z.string().min(1).max(100);
const taskRefText = z.string().regex(TASK_REF_PATTERN);
const tokenCount = z.number().int().min(0);
const panelTokenUsageSchema = z.object({
  input_new: tokenCount,
  cache_read: tokenCount,
  cache_write: tokenCount,
  output: tokenCount,
  input: tokenCount.optional(),
  unreported: z.array(z.enum(CACHE_COUNTS)).max(CACHE_COUNTS.length).optional(),
});
const panelModelUsageSchema = z
  .array(z.object({ model: z.string().min(1).max(200), usage: panelTokenUsageSchema }))
  .max(MODEL_USAGE_LIMIT);

export const taskReviewMaterialRequestSchema = z.object({
  type: z.literal("task:review_material_request"),
  request_id: requestId,
  task_ref: taskRefText,
  repo_path: absolutePath,
  worktree_path: absolutePath,
  branch: z.string().min(1).max(500),
  commit: z.string().min(1).max(200).optional(),
  base_ref: z.string().min(1).max(500).optional(),
  prior_commit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
});

export const taskReviewMaterialFrameSchema = z.object({
  type: z.literal("task:review_material"),
  request_id: requestId,
  outcome: z.enum(REVIEW_MATERIAL_OUTCOMES),
  reason: z.string().max(2_000).optional(),
  repo_key: z.string().min(1).max(500).optional(),
  base_ref: z.string().min(1).max(500).optional(),
  base_commit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  head_commit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  diff: z.string().max(PANEL_LIMITS.diffLength + 500).optional(),
  diff_truncated: z.boolean().optional(),
  incremental_diff: z.string().max(PANEL_LIMITS.incrementalDiffLength + 500).optional(),
  incremental_truncated: z.boolean().optional(),
});

export const panelStartFrameSchema = z.object({
  type: z.literal("panel:start"),
  panel_run_id: panelRunId,
  panel_id: panelId,
  kind: z.enum(PANEL_KINDS),
  runtime: z.string().min(1).max(40),
  model: z.string().min(1).max(200).optional(),
  system_prompt: z.string().min(1).max(PANEL_LIMITS.systemPromptLength),
  prompt: z.string().min(1).max(PANEL_LIMITS.promptLength),
  output_schema: z.record(z.string(), z.unknown()),
  timeout_ms: z.number().int().min(1_000).max(600_000),
  claude_account: claudeAccountRefSchema.optional(),
});

export const panelStopFrameSchema = z.object({
  type: z.literal("panel:stop"),
  panel_run_id: panelRunId,
  reason: z.enum(["requested", "ended"]),
});

export const panelEventFrameSchema = z.object({
  type: z.literal("panel:event"),
  panel_run_id: panelRunId,
  summary: z.string().min(1).max(MAX_RUN_ACTIVITY_LENGTH).nullable().optional(),
  last_activity_at: z
    .string()
    .max(40)
    .refine((value) => !Number.isNaN(Date.parse(value)), "Give an ISO timestamp")
    .nullable()
    .optional(),
});

export const panelAnswerFrameSchema = z.object({
  type: z.literal("panel:answer"),
  panel_run_id: panelRunId,
  outcome: z.enum(PANEL_ANSWER_OUTCOMES),
  output: z.string().max(PANEL_LIMITS.outputLength).optional(),
  model: z.string().min(1).max(200).optional(),
  error_class: z.string().max(100).optional(),
  reason: z.string().max(2_000).optional(),
  resets_at: z.string().max(100).optional(),
  limit_type: z.string().max(100).optional(),
  account_switched: z.boolean().optional(),
  usage: panelTokenUsageSchema.optional(),
  by_model: panelModelUsageSchema.optional(),
  ended_at: z.iso.datetime({ offset: true }).optional(),
  missing_pictures: z.array(z.object({ name: z.string().max(300).optional(), why: z.string().max(300), place: z.int().min(1).max(20).optional() })).max(20).optional(),
});
