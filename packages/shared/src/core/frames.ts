/** Schemas of the frames between a daemon, a browser and the server. */

import { z } from "zod";

import {
  CACHE_COUNTS,
  MAX_IDLE_STOP_MINUTES,
  MODEL_USAGE_LIMIT,
  MACHINE_DEVICES,
  MACHINE_DISK_PATH_LIMIT,
  RUNTIME_CATALOG_LIMITS,
  MAX_RUN_ACTIVITY_LENGTH,
  RUN_LOG_LIMITS,
  SIDE_QUESTION_FAILURES,
  SIDE_QUESTION_LIMITS,
  LIMIT_RESET_OUTCOMES,
  RUNTIME_USAGE_LIMITS,
  RUNNER_PAUSE_BY,
  DRAIN_BUSY_KINDS,
  RUNNER_PAUSE_LIMITS,
  STEERS_PER_END,
  type WebClientFrame,
  MAX_TASK_LABEL_VALUE_LENGTH,
  TASK_REF_PATTERN,
  PR_FEEDBACK_PER_PR,
  PR_FEEDBACK_SAID_MAX,
  PR_FEEDBACK_SIGNERS_MAX,
} from "../protocol/index.ts";

import {
  backgroundEnded, backgroundOutputRequestSchema, backgroundOutputSchema, backgroundProcesses, backgroundSnapshotSchema,
  backgroundWakeAnswerSchema, backgroundWakeRequestSchema, backgroundWakesSchema, backgroundWakesTakenSchema,
} from "./background.ts";
import { contextInputPartsSchema, runContextFrameSchema, runContextRequestSchema, runMcpFrameSchema, runMcpRequestSchema } from "./runContext.ts";
import { runtimeAccountRequestSchema, runtimeAccountResultSchema } from "./runtimeAccounts.ts";
import { runtimeLoginRequestSchema, runtimeLoginSchema } from "./runtimeLogins.ts";
import { idleStopMinutes, absolutePath } from "./fields.ts";
import {
  panelAnswerFrameSchema,
  panelEventFrameSchema,
  panelStartFrameSchema,
  panelStopFrameSchema,
  taskReviewMaterialFrameSchema,
  taskReviewMaterialRequestSchema,
} from "./panels.ts";
import { prFeedbackId, prFeedbackSchema } from "./prFeedback.ts";
import { releaseWatchFrameSchema, releaseWatchRequestSchema } from "./releaseWatch.ts";
import { repoPullsFrameSchema, repoPullsRequestSchema } from "./repoPulls.ts";

// --- Daemon protocol (docs/SUBSTRATE_AND_STACK.md §2.1) ---
// Unknown fields are dropped, not refused, so that either side can be upgraded first.

const runId = z.uuid();
const taskRefText = z.string().regex(TASK_REF_PATTERN);
const tokenCount = z.number().int().min(0);
const tokenUsageSchema = z.object({
  input_new: tokenCount,
  cache_read: tokenCount,
  cache_write: tokenCount,
  output: tokenCount,
  input: tokenCount.optional(),
  unreported: z.array(z.enum(CACHE_COUNTS)).max(CACHE_COUNTS.length).optional(),
});
const runtimeModel = z.string().min(1).max(200);
const modelUsageSchema = z.array(z.object({ model: runtimeModel, usage: tokenUsageSchema })).max(MODEL_USAGE_LIMIT);
const deliverySeq = z.number().int().min(0);
const turnSeq = z.number().int().min(1);
/** A text in a transcript, which the daemon cut to `RUN_LOG_LIMITS.textLength` plus a note of what it left out. */
const logText = z.string().max(RUN_LOG_LIMITS.textLength + 100);
const runLogEntrySchema = z.intersection(
  z.object({ at: z.string().max(40), sub_agent: z.string().max(500).optional() }),
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("input"), text: logText, parts: contextInputPartsSchema.optional() }),
    z.object({ kind: z.literal("text"), text: logText }),
    z.object({ kind: z.literal("reasoning"), text: logText }),
    z.object({
      kind: z.literal("tool"),
      tool: z.string().max(500),
      server: z.string().max(500).nullable().optional(),
      input: logText.optional(),
      output: logText.optional(),
      ok: z.boolean().optional(),
      exit_code: z.number().int().nullable().optional(),
    }),
    z.object({ kind: z.literal("turn_ended"), outcome: z.string().max(40), reason: logText.optional() }),
    z.object({ kind: z.literal("compacted") }),
    z.object({ kind: z.literal("exited"), code: z.number().int().nullable() }),
  ]),
);
const machineBytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pingSchema = z.object({ type: z.literal("ping") });
const pongSchema = z.object({ type: z.literal("pong") });
const runActivitySummary = z.string().min(1).max(MAX_RUN_ACTIVITY_LENGTH).nullable();
const runActivityTimestamp = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Give an ISO timestamp")
  .nullable();
const runActivityReportSchema = z.object({
  summary: runActivitySummary,
  last_activity_at: runActivityTimestamp,
});

const usageText = z.string().max(RUNTIME_USAGE_LIMITS.text);
const usageInstant = z.string().max(100);
/** What a daemon reports of a runtime's account (`runtime:usage`). */
const runtimeUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    plan: usageText.optional(),
    account: usageText.optional(),
    rate_limited: z.boolean(),
    windows: z
      .array(
        z.object({
          id: z.string().max(RUNTIME_USAGE_LIMITS.id).optional(),
          label: z.string().max(RUNTIME_USAGE_LIMITS.label),
          used_ratio: z.number().min(0).max(1),
          resets_at: usageInstant.optional(),
          duration_ms: z.number().min(0).optional(),
          scope: z
            .discriminatedUnion("kind", [
              z.object({ kind: z.literal("account") }),
              z.object({ kind: z.literal("model"), name: z.string().max(RUNTIME_USAGE_LIMITS.label) }),
              z.object({ kind: z.literal("models"), name: z.string().max(RUNTIME_USAGE_LIMITS.label) }),
            ])
            .optional(),
        }),
      )
      .max(RUNTIME_USAGE_LIMITS.windows),
    credits: z
      .object({ available: z.boolean(), unlimited: z.boolean().optional(), balance: z.string().max(100).optional() })
      .optional(),
    limit_resets: z
      .object({
        available: z.number().int().min(0),
        resets: z
          .array(
            z.object({
              id: z.string().min(1).max(RUNTIME_USAGE_LIMITS.id),
              status: z.enum(["available", "redeeming", "redeemed", "unknown"]),
              granted_at: usageInstant.optional(),
              expires_at: usageInstant.optional(),
              title: usageText.optional(),
              description: usageText.optional(),
            }),
          )
          .max(RUNTIME_USAGE_LIMITS.resets)
          .optional(),
      })
      .optional(),
  }),
  z.object({ status: z.enum(["reauth_required", "unsupported", "unavailable"]), reason: z.string().max(RUNTIME_USAGE_LIMITS.reason) }),
]);
const requestId = z.string().min(1).max(100);
const runnerPauseSchema = z.object({
  id: z.string().min(1).max(RUNNER_PAUSE_LIMITS.id),
  reason: z.string().max(RUNNER_PAUSE_LIMITS.reason),
  by: z.enum(RUNNER_PAUSE_BY),
  since: z.string(),
});
const runtimeName = z.string().min(1).max(40);

/** What a daemon may send to the server. */
export const daemonFrameSchema = z.discriminatedUnion("type", [
  releaseWatchFrameSchema,
  repoPullsFrameSchema,
  z.object({
    type: z.literal("runner:ready"),
    default_idle_stop_minutes: z.number().min(0).max(MAX_IDLE_STOP_MINUTES).optional(),
    runner_version: z.string().max(100),
    active_run_ids: z.array(runId).max(1_000),
    active_panel_run_ids: z.array(runId).max(1_000).optional(),
    received_through: z.record(runId, deliverySeq).optional(),
    background: backgroundProcesses.optional(),
    background_ended: backgroundEnded.optional(),
    run_activities: z.record(runId, runActivityReportSchema).optional(),
    features: z.array(z.string().min(1).max(100)).max(100).optional(),
    protocols: z.array(z.number().int().min(1).max(1_000)).max(100).optional(),
    build_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  }),
  backgroundSnapshotSchema,
  backgroundOutputSchema,
  backgroundWakeRequestSchema,
  backgroundWakesSchema,
  z.object({
    type: z.literal("run:event"),
    run_id: runId,
    summary: runActivitySummary.optional(),
    last_activity_at: runActivityTimestamp.optional(),
  }),
  z.object({ type: z.literal("run:turn_start"), run_id: runId, turn_seq: turnSeq.optional() }),
  z.object({
    type: z.literal("run:received"),
    run_id: runId,
    message_ids: z.array(z.uuid()).max(1_000),
    delivery_seq: deliverySeq.optional(),
  }),
  z.object({
    type: z.literal("run:turn_end"),
    run_id: runId,
    outcome: z.enum(["ok", "error", "aborted"]),
    error_class: z.string().max(100).optional(),
    reason: z.string().max(2_000).optional(),
    // Read leniently: a time the server cannot parse counts as none, and must not cost the turn's end.
    resets_at: z.string().max(100).optional(),
    limit_type: z.string().max(100).optional(),
    runtime_session_id: z.string().min(1).max(500).optional(),
    usage: tokenUsageSchema,
    by_model: modelUsageSchema.optional(),
    model: runtimeModel.optional(),
    delivered_through: deliverySeq.optional(),
    turn_seq: turnSeq.optional(),
    context_tokens: z.number().int().min(0).nullable().optional(),
    ended_at: z.iso.datetime({ offset: true }).optional(),
    account_switched: z.literal(true).optional(),
    steered: z.array(z.uuid()).max(STEERS_PER_END).optional(),
    steering: z.array(z.uuid()).max(STEERS_PER_END).optional(),
  }),
  z.object({ type: z.literal("run:steer_refused"), run_id: runId, steer_id: z.uuid() }),
  z.object({
    type: z.literal("run:stopped"),
    run_id: runId,
    reason: z.enum(["requested", "fenced", "idle", "failed", "unknown"]),
    usage: tokenUsageSchema.optional(),
    by_model: modelUsageSchema.optional(),
    model: runtimeModel.optional(),
  }),
  z.object({
    type: z.literal("workspace:settled"),
    task_ref: taskRefText,
    path: absolutePath,
    outcome: z.enum(["removed", "kept"]),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("task:prs"),
    request_id: requestId,
    open_prs: z
      .array(
        z.object({
          repo: z.string().min(1).max(200),
          number: z.number().int().min(1),
          url: z.string().min(1).max(500),
          draft: z.boolean(),
          mergeable: z.string().max(50).nullable(),
          head_ref: z.string().max(500),
          matched_by: z.enum(["branch", "trailer", "commit"]),
        }),
      )
      .max(100),
    error: z.string().max(2_000).optional(),
    merged_prs: z
      .array(
        z.object({
          repo: z.string().min(1).max(200),
          number: z.number().int().min(1),
          url: z.string().min(1).max(500),
          merge_commit: z.string().regex(/^[0-9a-f]{40,64}$/),
        }),
      )
      .max(100)
      .optional(),
    merged_error: z.string().max(2_000).optional(),
  }),
  z.object({
    type: z.literal("task:pr_watch"),
    request_id: requestId,
    tasks: z
      .array(
        z.object({
          task_ref: taskRefText,
          prs: z
            .array(
              z.object({
                repo: z.string().min(1).max(200),
                number: z.number().int().min(1),
                url: z.string().min(1).max(500),
                state: z.enum(["open", "merged", "closed"]),
                head: z.string().regex(/^[0-9a-f]{40,64}$/),
                base_ref: z.string().min(1).max(500).optional(),
                merge_commit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
                checks: z
                  .object({
                    signature: z.string().min(1).max(100),
                    total: z.number().int().min(1),
                    failed: z.array(z.string().min(1).max(300)).max(100),
                  })
                  .optional(),
                reviews: z
                  .array(z.object({ kind: z.enum(["code", "security"]), status: z.string().min(1).max(50), findings: z.boolean().nullable() }))
                  .max(2)
                  .optional(),
                feedback: z.array(prFeedbackSchema).max(PR_FEEDBACK_PER_PR).optional(),
              }),
            )
            .max(100),
          error: z.string().max(2_000).optional(),
        }),
      )
      .max(500),
  }),
  z.object({
    type: z.literal("run:side_answer"),
    request_id: z.string().min(1).max(100),
    outcome: z.enum(["answered", ...SIDE_QUESTION_FAILURES]),
    answer: z.string().max(SIDE_QUESTION_LIMITS.answerLength).optional(),
    truncated: z.boolean().optional(),
    reason: z.string().max(2_000).optional(),
    usage: tokenUsageSchema.optional(),
  }),
  runContextFrameSchema,
  runMcpFrameSchema,
  taskReviewMaterialFrameSchema,
  panelEventFrameSchema,
  panelAnswerFrameSchema,
  z.object({
    type: z.literal("run:logs"),
    request_id: z.string().min(1).max(100),
    first: z.number().int().min(0),
    entries: z.array(runLogEntrySchema).max(100_000),
    total: z.number().int().min(0),
    context: z
      .object({
        tokens: z.number().int().min(0).nullable(),
        window: z.number().int().min(1),
        at: z.iso.datetime({ offset: true }),
        this_turn: z.boolean(),
      })
      .optional(),
  }),
  pingSchema,
  pongSchema,
  z.object({ type: z.literal("runner:draining") }),
  z.object({
    type: z.literal("runner:drain"),
    pause_id: z.string().min(1).max(RUNNER_PAUSE_LIMITS.id),
    busy: z.array(z.object({ run_id: z.string().min(1).max(100), why: z.enum(DRAIN_BUSY_KINDS) })).max(1_000),
    quiet: z.boolean(),
  }),
  z.object({ type: z.literal("runtime:usage"), request_id: requestId, runtime: runtimeName, usage: runtimeUsageSchema }),
  runtimeAccountResultSchema,
  runtimeLoginSchema,
  z.object({
    type: z.literal("runtime:limit_reset_result"),
    request_id: requestId,
    runtime: runtimeName,
    outcome: z.enum(LIMIT_RESET_OUTCOMES),
    reason: z.string().max(RUNTIME_USAGE_LIMITS.reason).optional(),
  }),
  z.object({
    type: z.literal("runner:machine"),
    // A future device category must not cost the computer its memory and disk readings.
    device: z.enum(MACHINE_DEVICES).nullable().optional().catch(undefined),
    memory: z
      .object({ total: machineBytes, available: machineBytes })
      .refine((memory) => memory.available <= memory.total, "Memory available exceeds the total.")
      .nullable(),
    disk: z
      .object({
        path: z.string().min(1).max(MACHINE_DISK_PATH_LIMIT),
        total: machineBytes,
        used: machineBytes,
        free: machineBytes,
      })
      .refine((disk) => disk.used + disk.free <= disk.total, "Disk used and free exceed the total.")
      .nullable(),
  }),
  z.object({
    type: z.literal("runner:models"),
    runtimes: z.record(
      z.string().min(1).max(40),
      z.discriminatedUnion("status", [
        z.object({
          status: z.literal("ok"),
          models: z
            .array(
              z.object({
                id: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.id),
                display_name: z.string().max(RUNTIME_CATALOG_LIMITS.id).optional(),
                effort_levels: z.array(z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort)).max(RUNTIME_CATALOG_LIMITS.effortLevels).optional(),
                default_effort: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
                default: z.boolean().optional(),
              }),
            )
            .max(RUNTIME_CATALOG_LIMITS.models),
          side_question: z.boolean().optional(),
          isolated_panel: z.boolean().optional(),
          isolated_panel_reason: z.string().max(RUNTIME_CATALOG_LIMITS.reason).optional(),
        }),
        z.object({ status: z.literal("unavailable"), reason: z.string().max(RUNTIME_CATALOG_LIMITS.reason), signed_out: z.literal(true).optional() }),
      ]),
    ),
  }),
]);

/** What the server may send to a daemon. */
export const serverFrameSchema = z.discriminatedUnion("type", [
  releaseWatchRequestSchema,
  repoPullsRequestSchema,
  z.object({ type: z.literal("run:logs_request"), request_id: z.string().min(1).max(100), run_id: runId, after: z.number().int().min(0).optional() }),
  runContextRequestSchema,
  runMcpRequestSchema,
  z.object({
    type: z.literal("run:side_question"),
    request_id: z.string().min(1).max(100),
    run_id: runId,
    question: z.string().min(1).max(SIDE_QUESTION_LIMITS.questionLength),
  }),
  z.object({ type: z.literal("runner:welcome"), live_run_ids: z.array(runId), live_panel_run_ids: z.array(runId).optional(), pause: runnerPauseSchema.optional(), idle_report_ms: z.number().int().min(1).optional() }),
  z.object({ type: z.literal("runner:paused"), pause: runnerPauseSchema }),
  z.object({ type: z.literal("runner:resumed") }),
  z.object({ type: z.literal("runtime:usage_request"), request_id: requestId, runtime: runtimeName }),
  runtimeAccountRequestSchema,
  runtimeLoginRequestSchema,
  z.object({
    type: z.literal("runtime:limit_reset"),
    request_id: requestId,
    runtime: runtimeName,
    idempotency_key: z.string().min(1).max(200),
    reset_id: z.string().min(1).max(RUNTIME_USAGE_LIMITS.id).optional(),
  }),
  z.object({
    type: z.literal("run:start"),
    idle_stop_minutes: idleStopMinutes.optional(),
    run_id: runId,
    agent_handle: z.string().min(1),
    current_handle: z.string().min(1).optional(),
    runtime: z.string().min(1),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    resume: z.string().min(1).optional(),
    task_ref: taskRefText.optional(),
    repo: z.string().min(1).max(MAX_TASK_LABEL_VALUE_LENGTH).optional(),
  }),
  z.object({
    type: z.literal("run:deliver"),
    run_id: runId,
    mode: z.enum(["inline", "notice", "steer"]),
    steer_id: z.uuid().optional(),
    urgent: z.boolean(),
    text: z.string().min(1),
    seen: z.array(
      z.object({
        conversation_id: z.uuid(),
        target: z.string().min(1),
        read_seq: z.number().int().min(0),
        continuous: z.object({ from_seq: z.number().int().min(0), up_to_seq: z.number().int().min(0) }).optional(),
        messages: z.array(z.object({ id: z.uuid(), conv_seq: z.number().int().min(1) })),
      }),
    ),
    delivery_seq: deliverySeq.optional(),
    guide: z
      .object({
        channel: z.string().min(1),
        doc: z.string().min(1),
        doc_id: z.uuid(),
        version: z.number().int().min(1),
        content: z.string(),
      })
      .nullish(),
    fresh_session: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("run:stop"), run_id: runId, reason: z.enum(["requested", "ended"]) }),
  z.object({ type: z.literal("workspace:settle"), task_ref: taskRefText, repo_path: absolutePath, path: absolutePath }),
  z.object({
    type: z.literal("task:prs_request"),
    request_id: requestId,
    task_ref: taskRefText,
    workspaces: z.array(z.object({ repo_path: absolutePath, branch: z.string().min(1).max(500) })).max(100),
    links: z.array(z.string().min(1).max(500)).max(100),
    since: z.iso.datetime({ offset: true }).optional(),
  }),
  z.object({
    type: z.literal("task:pr_watch_request"),
    request_id: requestId,
    tasks: z
      .array(
        z.object({
          task_ref: taskRefText,
          workspaces: z.array(z.object({ repo_path: absolutePath, branch: z.string().min(1).max(500) })).max(100),
          since: z.iso.datetime({ offset: true }),
          said_feedback: z.array(prFeedbackId).max(PR_FEEDBACK_SAID_MAX).optional(),
        }),
      )
      .max(500),
    signers: z.array(z.string().min(1).max(32)).max(PR_FEEDBACK_SIGNERS_MAX).optional(),
  }),
  z.object({ type: z.literal("bg:stop"), id: z.string().min(1).max(100) }),
  backgroundOutputRequestSchema,
  backgroundWakeAnswerSchema,
  backgroundWakesTakenSchema,
  taskReviewMaterialRequestSchema,
  panelStartFrameSchema,
  panelStopFrameSchema,
  pingSchema,
  pongSchema,
]);

/** What a browser may send to the server at `/ws/web`. */
export const webClientFrameSchema: z.ZodType<WebClientFrame> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auth"), token: z.string().min(1).max(500).optional(), session_key: z.string().min(1).max(500).optional() }),
  pingSchema,
  pongSchema,
]);
