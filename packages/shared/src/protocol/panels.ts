/**
 * Identity-free multi-model discussion (`pier discuss`) and Task review (`pier task review`, `review=pr`):
 * one-shot isolated runtime runs without Pier chat membership, persistent sessions, host MCP, or external writes,
 * settled once into a single `by_server` event card (T-1229).
 */

import type { ConversationDto } from "./conversations.ts";
import type { ModelUsageDto, TokenUsage } from "./daemonFrames.ts";
import type { NotWoken } from "./wakes.ts";

export const PANEL_KINDS = ["discuss", "review"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export const PANEL_STATUSES = ["running", "completed", "failed", "canceled"] as const;
export type PanelStatus = (typeof PANEL_STATUSES)[number];

export const PANEL_SUBJECT_KINDS = ["message", "plan_message", "plan_doc", "code"] as const;

export const PANEL_TRIGGERS = ["manual", "pr"] as const;
export type PanelTrigger = (typeof PANEL_TRIGGERS)[number];

export const PANEL_RUN_STATUSES = ["running", "completed", "failed", "timed_out", "aborted", "unavailable"] as const;
export type PanelRunStatus = (typeof PANEL_RUN_STATUSES)[number];

export const PANEL_VERDICTS = ["pass", "findings", "error"] as const;
export type PanelVerdict = (typeof PANEL_VERDICTS)[number];

export const PANEL_FINDING_STATUSES = ["open", "resolved"] as const;
export type PanelFindingStatus = (typeof PANEL_FINDING_STATUSES)[number];

/** Runtimes invited to isolated multi-model panels when installed and verified. */
export const ISOLATED_PANEL_RUNTIMES = ["claude", "codex"] as const;
export type IsolatedPanelRuntime = (typeof ISOLATED_PANEL_RUNTIMES)[number];

/** Task label (`review=pr`) that opts an open Task into one automatic review per new pull request `(repo, base, head)`. */
export const TASK_REVIEW_LABEL = "review";
export const TASK_REVIEW_PR_VALUE = "pr";

/** A daemon that names this in `runner:ready.features` executes isolated `panel:start` runs and `task:review_material_request`. */
export const PANEL_RUN_FEATURE = "panel_run";

/** Longest `GET /api/panels/:id?wait=<seconds>` waits before returning the current state. */
export const PANEL_MAX_WAIT_SECONDS = 25;

/** Bounds on static material, per-model runtime deadlines, and output payloads. */
export const PANEL_LIMITS = {
  runtimeTimeoutMs: 180_000,
  serverDeadlineGraceMs: 15_000,
  promptLength: 240_000,
  systemPromptLength: 16_000,
  diffLength: 120_000,
  incrementalDiffLength: 40_000,
  planLength: 100_000,
  guideLength: 24_000,
  outputLength: 512_000,
  summaryLength: 600,
  bodyLength: 12_000,
  findingSummaryLength: 500,
  findingReproLength: 1_000,
  findingEvidenceLength: 1_000,
  maxFindings: 20,
  maxUnfetchedUrls: 20,
} as const;

/** `POST /api/conversations/:target/discuss` (where `:target` names an existing channel message `#channel:<seq>`). */
export interface DiscussRequestBody {
  /** Sending the same key again returns the first panel and starts nothing more. */
  readonly idempotency_key?: string | undefined;
}

/** `POST /api/tasks/:ref/review`. */
export interface TaskReviewRequestBody {
  /** Plan message (`T-42:5`) or Doc (`D-12`), pinned to its current version when requested; omit to review committed code. */
  readonly plan?: string | undefined;
  /** Repository name or path when the Task has more than one workspace. */
  readonly repo?: string | undefined;
  /** Commit SHA or ref in that repository to review (`HEAD` of the Task's clean worktree when omitted). */
  readonly commit?: string | undefined;
  /** Pull request number to review, locking its current head and target base branch. */
  readonly pr?: number | undefined;
  /** Sending the same key again returns the first panel and starts nothing more. */
  readonly idempotency_key?: string | undefined;
}

export interface PanelGuideRefDto {
  readonly doc: string;
  readonly version: number;
}

/** Exact pinned material a panel ran against, with explicit disclosures for unfetched URLs, truncation, and unexecuted tests. */
export type PanelSubjectDto =
  | {
      readonly kind: "message";
      /** `#general:12`. */
      readonly source_target: string;
      readonly source_seq: number;
      readonly guide?: PanelGuideRefDto | null | undefined;
      readonly unfetched_urls?: readonly string[] | undefined;
    }
  | {
      readonly kind: "plan_message";
      /** `T-42:5`. */
      readonly source_ref: string;
      readonly source_seq: number;
      readonly truncated?: boolean | undefined;
      readonly guide?: PanelGuideRefDto | null | undefined;
      readonly unfetched_urls?: readonly string[] | undefined;
    }
  | {
      readonly kind: "plan_doc";
      /** `D-12`. */
      readonly doc_ref: string;
      readonly doc_version: number;
      readonly truncated?: boolean | undefined;
      readonly guide?: PanelGuideRefDto | null | undefined;
      readonly unfetched_urls?: readonly string[] | undefined;
    }
  | {
      readonly kind: "code";
      /** Normalized cross-machine repository key (`owner/name` or canonical repository name). */
      readonly repo: string;
      readonly base_ref?: string | null | undefined;
      readonly base_commit: string;
      readonly head_commit: string;
      readonly prior_commit?: string | null | undefined;
      readonly pr_number?: number | null | undefined;
      readonly diff_truncated: boolean;
      /** Always false: isolated panel reviewers never execute tests or commands. */
      readonly tests_executed: false;
      readonly guide?: PanelGuideRefDto | null | undefined;
      readonly unfetched_urls?: readonly string[] | undefined;
    };

/** One review finding tracked across rounds on the same Task scope (`plan` or `(code, repo)`). */
export interface PanelFindingDto {
  /** Stable short identifier within the Task's scope (`F1`, `F2`, ...). */
  readonly id: string;
  readonly summary: string;
  /** Concrete reproduction seed, command, or counterexample (`repro: ... --seed 13326`), when reported. */
  readonly repro?: string | null | undefined;
  readonly status: PanelFindingStatus;
  /** Citation from the complete pinned plan or untruncated diff when `resolved`, or why it stayed open. */
  readonly evidence?: string | null | undefined;
}

/** One invited runtime's outcome within a panel. */
export interface PanelModelRunDto {
  readonly id: string;
  readonly runtime: string;
  readonly model: string | null;
  readonly runner_name: string | null;
  readonly status: PanelRunStatus;
  /** For `discuss` when `completed`: one-line position. */
  readonly position?: string | null | undefined;
  /** For `discuss` when `completed`: concrete evidence or condition that would flip that position. */
  readonly flip_condition?: string | null | undefined;
  /** Markdown analysis body when `completed`. */
  readonly body?: string | null | undefined;
  /** Why the runtime did not produce a valid structured answer (`unavailable`, `failed`, `timed_out`, `aborted`). */
  readonly reason?: string | null | undefined;
  readonly started_at: string;
  readonly ended_at: string | null;
}

/**
 * Structured provenance and per-model results on the single `by_server` event card written when a panel settles
 * (`MessageDto.panel`). Headless reviews are static and advisory (`advisory_only: true`), never substituting for
 * named-agent PR review or a person's approval.
 */
export interface PanelConclusionDto {
  readonly panel_id: string;
  readonly kind: PanelKind;
  readonly trigger: PanelTrigger;
  readonly status: "completed" | "failed";
  readonly subject: PanelSubjectDto;
  /** For `review`: `pass` (zero open findings on untruncated material), `findings`, or `error`. */
  readonly verdict?: PanelVerdict | undefined;
  readonly summary: string;
  readonly models: readonly PanelModelRunDto[];
  readonly open_findings?: readonly PanelFindingDto[] | undefined;
  readonly resolved_findings?: readonly PanelFindingDto[] | undefined;
  readonly advisory_only?: true | undefined;
}

export interface PanelDto {
  readonly id: string;
  readonly kind: PanelKind;
  readonly trigger: PanelTrigger;
  readonly status: PanelStatus;
  readonly conversation: ConversationDto;
  readonly task_ref: string | null;
  readonly requested_by: string;
  readonly subject: PanelSubjectDto;
  readonly verdict?: PanelVerdict | null | undefined;
  readonly models: readonly PanelModelRunDto[];
  readonly open_findings?: readonly PanelFindingDto[] | undefined;
  readonly resolved_findings?: readonly PanelFindingDto[] | undefined;
  /** `conv_seq` of the settled `by_server` event card in `conversation`, or null while running or canceled. */
  readonly message_seq: number | null;
  readonly created_at: string;
  readonly deadline_at: string;
  readonly settled_at: string | null;
  /** Agents the settled card would have woken had the hop limit not been reached (`15 -> 16`). */
  readonly not_woken?: NotWoken | undefined;
}

export interface PanelResponse {
  readonly panel: PanelDto;
  /** True when `idempotency_key` matched an earlier request. */
  readonly replayed?: boolean | undefined;
}

/** An in-flight isolated panel run on `GET /api/runs` (`RunsResponse.panels`). */
export interface LivePanelRunDto {
  readonly id: string;
  readonly panel_id: string;
  readonly kind: PanelKind;
  readonly trigger: PanelTrigger;
  readonly runtime: string;
  readonly model: string | null;
  readonly runner_id: string;
  readonly runner_name: string;
  readonly conversation: ConversationDto | null;
  readonly task_ref: string | null;
  readonly started_at: string;
  readonly activity?: string | null | undefined;
  readonly last_activity_at?: string | null | undefined;
}

/** Summary of an in-flight headless review on `TaskDto.active_panel`. */
export interface TaskActivePanelDto {
  readonly id: string;
  readonly trigger: PanelTrigger;
  readonly runtime: string;
  readonly started_at: string;
}

// --- Server <-> Daemon frames ---

/** Ask the daemon holding a Task's workspace to extract immutable commit SHAs and bounded static git diffs. */
export interface TaskReviewMaterialRequestFrame {
  readonly type: "task:review_material_request";
  readonly request_id: string;
  readonly task_ref: string;
  readonly repo_path: string;
  readonly worktree_path: string;
  readonly branch: string;
  /** Explicit commit/ref (`--commit` or PR `head`); omitted for bare `pier task review` (requires clean worktree `HEAD`). */
  readonly commit?: string | undefined;
  /** PR target branch name (`main`, `release/1.0`) when locking diff base to an open PR's target branch. */
  readonly base_ref?: string | undefined;
  /** Earlier reviewed head commit on the same `(task_id, repo_key)` scope, for an auxiliary `prior..head` diff. */
  readonly prior_commit?: string | undefined;
}

export const REVIEW_MATERIAL_OUTCOMES = ["ok", "dirty_worktree", "no_commits", "missing_commit", "invalid_repo"] as const;
export type ReviewMaterialOutcome = (typeof REVIEW_MATERIAL_OUTCOMES)[number];

export interface TaskReviewMaterialFrame {
  readonly type: "task:review_material";
  readonly request_id: string;
  readonly outcome: ReviewMaterialOutcome;
  readonly reason?: string | undefined;
  /** Normalized cross-machine repository identifier (`owner/name` from remote URL, or canonical path fallback). */
  readonly repo_key?: string | undefined;
  readonly base_ref?: string | undefined;
  readonly base_commit?: string | undefined;
  readonly head_commit?: string | undefined;
  readonly diff?: string | undefined;
  readonly diff_truncated?: boolean | undefined;
  readonly incremental_diff?: string | undefined;
  readonly incremental_truncated?: boolean | undefined;
}

/** Start one isolated zero-tool, ephemeral, schema-constrained runtime invocation. */
export interface PanelStartFrame {
  readonly type: "panel:start";
  readonly panel_run_id: string;
  readonly panel_id: string;
  readonly kind: PanelKind;
  readonly runtime: string;
  readonly model?: string | undefined;
  readonly system_prompt: string;
  readonly prompt: string;
  readonly output_schema: Readonly<Record<string, unknown>>;
  readonly timeout_ms: number;
}

export interface PanelStopFrame {
  readonly type: "panel:stop";
  readonly panel_run_id: string;
  readonly reason: "requested" | "ended";
}

export interface PanelEventFrame {
  readonly type: "panel:event";
  readonly panel_run_id: string;
  readonly summary?: string | null | undefined;
  readonly last_activity_at?: string | null | undefined;
}

export const PANEL_ANSWER_OUTCOMES = ["completed", "failed", "timed_out", "aborted", "unsupported"] as const;
export type PanelAnswerOutcome = (typeof PANEL_ANSWER_OUTCOMES)[number];

export interface PanelAnswerFrame {
  readonly type: "panel:answer";
  readonly panel_run_id: string;
  readonly outcome: PanelAnswerOutcome;
  /** Raw JSON string matching `output_schema` when `outcome === "completed"`. */
  readonly output?: string | undefined;
  readonly model?: string | undefined;
  readonly error_class?: string | undefined;
  readonly reason?: string | undefined;
  readonly resets_at?: string | undefined;
  readonly limit_type?: string | undefined;
  /** The machine's sign-in for this runtime moved to another account after this isolated session opened (`loginGate.ts`). */
  readonly account_switched?: boolean | undefined;
  readonly usage?: TokenUsage | undefined;
  readonly by_model?: readonly ModelUsageDto[] | undefined;
  readonly ended_at?: string | undefined;
}
