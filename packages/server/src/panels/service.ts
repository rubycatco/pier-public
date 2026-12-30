/**
 * Orchestrates identity-free `pier task review` / `review=pr` panels on the server (T-1229):
 * creation, idempotent replay, static material requests, daemon frame handling, `deadline_at` sweep, and long-poll reads.
 */

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  MATERIAL_REQUEST_TIMEOUT_MS,
  OPEN_TASK_STATUSES,
  PANEL_RUN_FEATURE,
  TASK_REVIEW_LABEL,
  TASK_REVIEW_PR_VALUE,
  taskRef,
  type PanelAnswerFrame,
  type PanelEventFrame,
  type PanelResponse,
  type PanelStartFrame,
  type PrStatusDto,
  type ServerFrame,
  type TaskReviewMaterialFrame,
  type TaskReviewMaterialRequestFrame,
  type TaskReviewRequestBody,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import {
  actors,
  conversations,
  panelRuns,
  panels,
  tasks,
  taskWorkspaces,
} from "../db/schema.ts";
import {
  ConversationArchivedError,
  InvalidRequestError,
  RunnerUnavailableError,
  TaskConflictError,
  TaskNotFoundError,
  WakeRefusedError,
} from "../errors.ts";
import { NO_ACCOUNT_USAGE, type AccountUsages } from "../runs/accountUsage.ts";
import type { LimitPolicy } from "../runs/credentialLimits.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import type { RunActivityEntry } from "../runs/runActivity.ts";
import { taskWakeDepthLimit } from "../runs/wake.ts";
import { timeTick } from "../slowOperations.ts";
import type { TaskPrs } from "../tasks/taskPrs.ts";
import { namedBy, visibleTaskIds } from "../tasks/taskView.ts";
import { loadCarriedFindings } from "./findings.ts";
import { loadPanelDto, requireTaskReviewInitiator } from "./panelView.ts";
import {
  createAutoPrReviewInTx,
  createManualReviewInTx,
  type PreparedCodeMaterial,
} from "./reviewTransactions.ts";
import {
  chooseManualReviewWorkspace,
  orderCandidateWorkspacesForPr,
  repoKeyMatchesPr,
  readForReview,
  reviewAssigneeColumns,
  selectHeterogeneousReviewSlot,
  type RunnerEnvironment,
} from "./runnerSelection.ts";
import {
  recordPanelRunAnswer,
  trySettlePanel,
  type SettledPanelOutcome,
  type StoppedPanelRun,
} from "./settlePanel.ts";

const DEFAULT_SWEEP_EVERY_MS = 5_000;
const DEFAULT_LIMIT_POLICY: LimitPolicy = {
  limitBackoffBaseMs: 60_000,
  limitBackoffMaxMs: 60 * 60_000,
};

export interface Panels {
  reviewTask(actor: Actor, reference: string, body: TaskReviewRequestBody): Promise<PanelResponse>;
  reviewOpenPrs(taskId: string, prs: readonly PrStatusDto[]): Promise<void>;
  read(actor: Actor, panelId: string, waitSeconds: number): Promise<PanelResponse>;
  settleAfterStop(panelId: string): Promise<void>;
  stopRuns(runsToStop: readonly StoppedPanelRun[], reason: "requested" | "ended"): void;
  livePanelRunIdsFor(runnerId: string): Promise<string[]>;
  materialAnswered(runnerId: string, frame: TaskReviewMaterialFrame): void;
  eventReported(runnerId: string, frame: PanelEventFrame): Promise<void>;
  answered(runnerId: string, frame: PanelAnswerFrame): Promise<void>;
  ready(runnerId: string, features: readonly string[] | undefined, activePanelRunIds: readonly string[] | undefined): Promise<void>;
  disconnected(runnerId: string): void;
  sweep(): Promise<void>;
  close(): void;
}

export interface CreatePanelsOptions {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly isRunnerOnline: (runnerId: string) => boolean;
  readonly runtimeEnabled?: (runnerId: string, runtime: string) => boolean;
  readonly acceptsWork: (runnerId: string) => boolean;
  /** Whether the runner's daemon can be told which Claude account a review is to run on. */
  readonly knowsClaudeAccounts?: (runnerId: string) => boolean;
  /** As the orchestrator's: a review follows the order of its Task's assignee. */
  readonly accountUsage?: AccountUsages;
  readonly taskPrs?: TaskPrs | undefined;
  readonly wakeDepthLimit: number;
  readonly limitPolicy?: LimitPolicy;
  readonly now?: () => Date;
  readonly sweepEveryMs?: number;
  readonly onRunsChanged?: () => void;
  /** Only what a panel's model run is doing changed: `activity`, as stored. */
  readonly onRunActivity?: (run: { readonly id: string; readonly conversationId: string; readonly activity: RunActivityEntry }) => void;
  /** The Tasks of these workrooms show another review. */
  readonly onTasksChanged?: (workroomIds: readonly string[]) => void;
  readonly onConversationUpdated?: (conversationId: string) => void;
  readonly onInboxChanged?: (actorId: string) => void;
  readonly onTaskWake?: () => void;
  readonly onTraced?: () => void;
}

interface WaitingMaterial {
  readonly runnerId: string;
  readonly resolve: (frame: TaskReviewMaterialFrame) => void;
  readonly reject: (error: Error) => void;
}

const taskHome = alias(conversations, "panel_svc_task_home");

export function createPanels(options: CreatePanelsOptions): Panels {
  const { db, send } = options;
  const now = options.now ?? (() => new Date());
  const limitPolicy = options.limitPolicy ?? DEFAULT_LIMIT_POLICY;
  const capableRunners = new Set<string>();
  const waitingMaterials = new Map<string, WaitingMaterial>();
  const waiters = new Map<string, Set<() => void>>();
  const runnerQueues = new Map<string, Promise<void>>();
  let closed = false;

  function inRunnerOrder(runnerId: string, work: () => Promise<void>): Promise<void> {
    const prev = runnerQueues.get(runnerId) ?? Promise.resolve();
    let tail!: Promise<void>;
    const current = prev.then(work).finally(() => {
      if (runnerQueues.get(runnerId) === tail) runnerQueues.delete(runnerId);
    });
    tail = current.catch(() => {});
    runnerQueues.set(runnerId, tail);
    return current;
  }

  const runnerEnv: RunnerEnvironment = {
    isRunnerOnline: options.isRunnerOnline,
    acceptsWork: options.acceptsWork,
    supportsPanels: (runnerId) => capableRunners.has(runnerId),
    knowsClaudeAccounts: options.knowsClaudeAccounts ?? (() => false),
    accountUsage: options.accountUsage ?? NO_ACCOUNT_USAGE,
  };

  function notifyWaiters(panelId: string): void {
    const set = waiters.get(panelId);
    if (set === undefined) return;
    waiters.delete(panelId);
    for (const resolve of set) resolve();
  }

  function stopRuns(runsToStop: readonly StoppedPanelRun[], reason: "requested" | "ended"): void {
    for (const item of runsToStop) {
      send(item.runnerId, { type: "panel:stop", panel_run_id: item.panelRunId, reason });
    }
  }

  function emitSettled(outcome: SettledPanelOutcome | undefined): void {
    if (outcome === undefined) return;
    stopRuns(outcome.stoppedRuns, "ended");
    notifyWaiters(outcome.panelId);
    options.onRunsChanged?.();
    if (outcome.taskId !== null) options.onTasksChanged?.([outcome.conversationId]);
    if (outcome.status !== "canceled") {
      options.onConversationUpdated?.(outcome.conversationId);
      for (const actorId of new Set(outcome.inboxActorIds)) options.onInboxChanged?.(actorId);
    }
    if (outcome.traced) options.onTraced?.();
    if (outcome.wakes) options.onTaskWake?.();
  }

  async function requestReviewMaterial(
    runnerId: string,
    payload: Omit<TaskReviewMaterialRequestFrame, "type" | "request_id">,
  ): Promise<TaskReviewMaterialFrame> {
    if (!options.isRunnerOnline(runnerId) || !capableRunners.has(runnerId)) {
      throw new RunnerUnavailableError(
        "The runner holding this Task's git workspace is offline or does not support isolated headless reviews.",
      );
    }
    const requestId = randomUUID();
    const promise = new Promise<TaskReviewMaterialFrame>((resolve, reject) => {
      waitingMaterials.set(requestId, { runnerId, resolve, reject });
    });
    const timer = setTimeout(() => {
      waitingMaterials
        .get(requestId)
        ?.reject(new RunnerUnavailableError("The runner holding the Task's workspace did not answer in time."));
    }, MATERIAL_REQUEST_TIMEOUT_MS);
    timer.unref();
    try {
      if (!send(runnerId, { type: "task:review_material_request", request_id: requestId, ...payload })) {
        throw new RunnerUnavailableError("The runner holding this Task's git workspace is not connected.");
      }
      return await promise;
    } finally {
      clearTimeout(timer);
      waitingMaterials.delete(requestId);
    }
  }

  async function dispatchPanelStarts(
    panelId: string,
    dispatches: readonly { readonly runnerId: string; readonly frame: PanelStartFrame }[],
  ): Promise<void> {
    options.onRunsChanged?.();
    for (const item of dispatches) {
      // Selection and creation ran in a transaction. The owner may have turned this runtime off since.
      const turnedOff = options.runtimeEnabled?.(item.runnerId, item.frame.runtime) === false;
      if (turnedOff || !send(item.runnerId, item.frame)) {
        const failedAt = now();
        // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 2 invited models.
        const recorded = await recordPanelRunAnswer(
          db,
          item.runnerId,
          {
            type: "panel:answer",
            panel_run_id: item.frame.panel_run_id,
            outcome: "failed",
            reason: turnedOff ? `${item.frame.runtime} stopped taking work before the panel started.` : "The runner disconnected before starting the isolated panel run.",
            ended_at: failedAt.toISOString(),
          },
          limitPolicy,
          failedAt,
        );
        if (recorded?.trySettle) {
          // oxlint-disable-next-line no-await-in-loop -- Bounded to at most 2 invited models.
          const settled = await trySettlePanel(db, panelId, {
            wakeDepthLimit: options.wakeDepthLimit,
            now: failedAt,
          });
          emitSettled(settled);
        }
      }
    }
  }

  async function sweep(): Promise<void> {
    if (closed) return;
    const currentNow = now();
    const expired = await db
      .select({ id: panels.id })
      .from(panels)
      .where(and(eq(panels.status, "running"), lte(panels.deadlineAt, currentNow)))
      .limit(50);

    for (const row of expired) {
      // oxlint-disable-next-line no-await-in-loop -- Settles each expired panel in its own short transaction.
      const settled = await trySettlePanel(db, row.id, {
        forceTimeout: true,
        wakeDepthLimit: options.wakeDepthLimit,
        now: currentNow,
      });
      emitSettled(settled);
    }
  }

  const sweepEveryMs = options.sweepEveryMs ?? DEFAULT_SWEEP_EVERY_MS;
  const timer =
    sweepEveryMs > 0
      ? setInterval(
          () => void timeTick("panel_sweep", () => sweep().catch((err: unknown) => console.error("Sweeping expired panels failed:", err))),
          sweepEveryMs,
        )
      : undefined;
  timer?.unref();

  return {
    async reviewTask(actor, reference, body) {
      const named = namedBy(reference);
      const [initialTask] =
        named === undefined
          ? []
          : await db
              .select({
                id: tasks.id,
                number: tasks.taskNumber,
                title: tasks.title,
                status: tasks.status,
                assigneeId: tasks.assigneeId,
                workroomId: tasks.workroomConversationId,
                createdAt: tasks.createdAt,
                roomArchivedAt: conversations.archivedAt,
                homeArchivedAt: taskHome.archivedAt,
              })
              .from(tasks)
              .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
              .leftJoin(taskHome, eq(taskHome.id, conversations.parentConversationId))
              .where(named);
      if (initialTask === undefined || !(await visibleTaskIds(db, actor.id, [initialTask.id])).has(initialTask.id)) {
        throw new TaskNotFoundError(reference);
      }
      const ref = taskRef(initialTask.number);
      if (initialTask.roomArchivedAt !== null || initialTask.homeArchivedAt !== null) {
        throw new ConversationArchivedError(ref);
      }

      const preCheckRun =
        actor.run === undefined ? undefined : await db.transaction((tx) => holdRunLive(tx, actor.run!.id));
      requireTaskReviewInitiator({
        actor,
        callersRunTaskId: preCheckRun?.taskId,
        taskId: initialTask.id,
        taskAssigneeId: initialTask.assigneeId,
        ref,
      });

      const initialWakeDepth = wakeDepthOf(actor, preCheckRun);
      const taskLimit = taskWakeDepthLimit(options.wakeDepthLimit);
      if (actor.kind === "agent" && initialWakeDepth > taskLimit) {
        throw new WakeRefusedError(
          `Cannot start a Task review at hop ${preCheckRun?.wakeDepth ?? initialWakeDepth}: the Task hop limit (${taskLimit}) has been reached.`,
        );
      }

      if (body.idempotency_key !== undefined) {
        const [existing] = await db
          .select({ id: panels.id })
          .from(panels)
          .where(
            and(
              eq(panels.requestedBy, actor.id),
              eq(panels.conversationId, initialTask.workroomId),
              eq(panels.idempotencyKey, body.idempotency_key),
            ),
          );
        if (existing !== undefined) {
          return { panel: await loadPanelDto(db, actor.id, existing.id), replayed: true };
        }
      }

      if (initialTask.status === "done" || initialTask.status === "canceled") {
        throw new TaskConflictError(`${ref} is ${initialTask.status}; reopen it before running a review.`);
      }
      const [runningNow] = await db
        .select({ id: panels.id })
        .from(panels)
        .where(and(eq(panels.taskId, initialTask.id), eq(panels.status, "running")));
      if (runningNow !== undefined) {
        throw new TaskConflictError(`${ref} already has a review panel running.`);
      }

      const [initialAssignee] =
        initialTask.assigneeId === null
          ? []
          : await db
              .select(reviewAssigneeColumns)
              .from(actors)
              .where(eq(actors.id, initialTask.assigneeId));
      await readForReview(db, runnerEnv, initialTask.id, now);
      await selectHeterogeneousReviewSlot(db, runnerEnv, initialAssignee, now());

      let preparedCode: PreparedCodeMaterial | undefined;
      if (body.plan === undefined) {
        const workspaces = await db
          .select({
            runnerId: taskWorkspaces.runnerId,
            repoPath: taskWorkspaces.repoPath,
            worktreePath: taskWorkspaces.path,
            branch: taskWorkspaces.branch,
          })
          .from(taskWorkspaces)
          .where(and(eq(taskWorkspaces.taskId, initialTask.id), isNull(taskWorkspaces.keptAt)))
          .orderBy(asc(taskWorkspaces.repoPath));

        const selectedWs = chooseManualReviewWorkspace(workspaces, ref, body.repo);

        let commitToReview = body.commit;
        let baseRefToReview: string | undefined;
        if (body.pr !== undefined) {
          if (options.taskPrs === undefined || !options.taskPrs.canWatch(selectedWs.runnerId)) {
            throw new RunnerUnavailableError(
              `Cannot inspect PR #${body.pr} because the runner holding ${ref}'s workspace cannot query GitHub right now.`,
            );
          }
          const watched = await options.taskPrs.watch(selectedWs.runnerId, {
            tasks: [
              {
                task_ref: ref,
                since: initialTask.createdAt.toISOString(),
                workspaces: [{ repo_path: selectedWs.repoPath, branch: selectedWs.branch }],
              },
            ],
          });
          const taskEntry = watched.tasks[0];
          if (taskEntry?.error !== undefined) {
            throw new RunnerUnavailableError(`Could not read ${ref}'s pull requests: ${taskEntry.error}.`);
          }
          const matchedPr = taskEntry?.prs.find((p) => p.number === body.pr);
          if (matchedPr === undefined) {
            throw new InvalidRequestError(`PR #${body.pr} was not found among ${ref}'s pull requests.`);
          }
          commitToReview = matchedPr.head;
          baseRefToReview = matchedPr.base_ref;
        }

        const [latestPriorCode] = await db
          .select({ headCommit: panels.headCommit })
          .from(panels)
          .where(
            and(
              eq(panels.taskId, initialTask.id),
              eq(panels.subjectKind, "code"),
              eq(panels.status, "completed"),
            ),
          )
          .orderBy(desc(panels.settledAt))
          .limit(1);

        const material = await requestReviewMaterial(selectedWs.runnerId, {
          task_ref: ref,
          repo_path: selectedWs.repoPath,
          worktree_path: selectedWs.worktreePath,
          branch: selectedWs.branch,
          ...(commitToReview === undefined ? {} : { commit: commitToReview }),
          ...(baseRefToReview === undefined ? {} : { base_ref: baseRefToReview }),
          ...(latestPriorCode?.headCommit === null || latestPriorCode?.headCommit === undefined
            ? {}
            : { prior_commit: latestPriorCode.headCommit }),
        });

        if (material.outcome === "dirty_worktree" || material.outcome === "no_commits") {
          throw new TaskConflictError(material.reason ?? `Cannot review ${ref}: ${material.outcome}.`);
        }
        if (material.outcome !== "ok" || material.repo_key === undefined || material.base_commit === undefined || material.head_commit === undefined) {
          throw new InvalidRequestError(material.reason ?? `Cannot extract git diff for ${ref}.`);
        }

        preparedCode = {
          repoKey: material.repo_key,
          repoPath: selectedWs.repoPath,
          baseRef: material.base_ref,
          baseCommit: material.base_commit,
          headCommit: material.head_commit,
          priorCommit: material.incremental_diff === undefined ? undefined : (latestPriorCode?.headCommit ?? undefined),
          prNumber: body.pr,
          diff: material.diff ?? "",
          diffTruncated: material.diff_truncated === true,
          incrementalDiff: material.incremental_diff,
        };
      }

      await readForReview(db, runnerEnv, initialTask.id, now);
      const created = await createManualReviewInTx(db, runnerEnv, options.wakeDepthLimit, now(), {
        actor,
        taskId: initialTask.id,
        trigger: "manual",
        idempotencyKey: body.idempotency_key,
        planTarget: body.plan,
        preparedCode,
      });

      if (!created.replayed) {
        options.onTasksChanged?.([initialTask.workroomId]);
        await dispatchPanelStarts(created.panel.id, created.dispatches);
      }
      return { panel: created.panel, ...(created.replayed ? { replayed: true } : {}) };
    },

    async reviewOpenPrs(taskId, prs) {
      const openPrs = prs.filter((p) => p.state === "open");
      if (openPrs.length === 0) return;

      const [taskSnap] = await db
        .select({
          id: tasks.id,
          number: tasks.taskNumber,
          status: tasks.status,
          assigneeId: tasks.assigneeId,
          labels: tasks.labels,
          workroomId: tasks.workroomConversationId,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      if (
        taskSnap === undefined ||
        taskSnap.assigneeId === null ||
        !(OPEN_TASK_STATUSES as readonly string[]).includes(taskSnap.status) ||
        taskSnap.labels[TASK_REVIEW_LABEL] !== TASK_REVIEW_PR_VALUE
      ) {
        return;
      }

      const [runningOnTask] = await db
        .select({ id: panels.id })
        .from(panels)
        .where(and(eq(panels.taskId, taskId), eq(panels.status, "running")));
      if (runningOnTask !== undefined) return;

      const workspaces = await db
        .select({
          runnerId: taskWorkspaces.runnerId,
          repoPath: taskWorkspaces.repoPath,
          worktreePath: taskWorkspaces.path,
          branch: taskWorkspaces.branch,
        })
        .from(taskWorkspaces)
        .where(and(eq(taskWorkspaces.taskId, taskId), isNull(taskWorkspaces.keptAt)));
      if (workspaces.length === 0) return;

      const ref = taskRef(taskSnap.number);
      for (const pr of openPrs) {
        const prRepoKey = pr.repo.toLowerCase();
        const candidates = orderCandidateWorkspacesForPr(
          workspaces.filter((ws) => options.isRunnerOnline(ws.runnerId) && capableRunners.has(ws.runnerId)),
          prRepoKey,
        );
        if (candidates.length === 0) continue;

        // oxlint-disable-next-line no-await-in-loop -- Bounded to open PRs of a single Task; stops on first dispatch.
        const carried = await loadCarriedFindings(db, taskId, { kind: "code", repoKey: prRepoKey });
        let matched:
          | {
              readonly ws: (typeof workspaces)[number];
              readonly repoKey: string;
              readonly baseCommit: string;
              readonly headCommit: string;
              readonly material: TaskReviewMaterialFrame;
            }
          | undefined;
        for (const ws of candidates) {
          try {
            // Probe candidate workspaces until the repository matching `pr.repo` resolves `(repo_key, base_commit, head_commit)`.
            // oxlint-disable-next-line no-await-in-loop -- Probes candidate workspaces of this Task in order until the matching clone answers.
            const probe = await requestReviewMaterial(ws.runnerId, {
              task_ref: ref,
              repo_path: ws.repoPath,
              worktree_path: ws.worktreePath,
              branch: ws.branch,
              commit: pr.head,
              ...(pr.base_ref === undefined ? {} : { base_ref: pr.base_ref }),
              ...(carried.priorHeadCommit === undefined ? {} : { prior_commit: carried.priorHeadCommit }),
            });
            if (
              probe.outcome === "ok" &&
              probe.repo_key !== undefined &&
              probe.base_commit !== undefined &&
              probe.head_commit !== undefined &&
              repoKeyMatchesPr(probe.repo_key, prRepoKey)
            ) {
              matched = {
                ws,
                repoKey: probe.repo_key,
                baseCommit: probe.base_commit,
                headCommit: probe.head_commit,
                material: probe,
              };
              break;
            }
          } catch {
            continue;
          }
        }
        if (matched === undefined) continue;
        const { ws: matchingWs, repoKey, baseCommit, headCommit, material } = matched;

        // oxlint-disable-next-line no-await-in-loop -- Bounded to open PRs of a single Task; stops on first dispatch.
        const [alreadyHandled] = await db
          .select({ id: panels.id })
          .from(panels)
          .where(
            and(
              eq(panels.taskId, taskId),
              eq(panels.repoKey, repoKey),
              eq(panels.baseCommit, baseCommit),
              eq(panels.headCommit, headCommit),
              or(eq(panels.trigger, "pr"), eq(panels.status, "completed")),
            ),
          )
          .limit(1);
        if (alreadyHandled !== undefined) continue;

        try {
          // oxlint-disable-next-line no-await-in-loop -- as below.
          await readForReview(db, runnerEnv, taskId, now);
          // oxlint-disable-next-line no-await-in-loop -- At most one auto-review starts per Task per watch tick.
          const started = await createAutoPrReviewInTx(db, runnerEnv, options.wakeDepthLimit, now(), {
            taskId,
            pr,
            repoKey,
            repoPath: matchingWs.repoPath,
            baseRef: material.base_ref ?? pr.base_ref,
            baseCommit,
            headCommit,
            priorCommit: material.incremental_diff === undefined ? undefined : carried.priorHeadCommit,
            diff: material.diff ?? "",
            diffTruncated: material.diff_truncated === true,
            incrementalDiff: material.incremental_diff,
          });
          if (started !== undefined) {
            options.onTasksChanged?.([taskSnap.workroomId]);
            // oxlint-disable-next-line no-await-in-loop -- Stops the loop right after starting this Task's one review.
            await dispatchPanelStarts(started.panelId, started.dispatches);
            return;
          }
        } catch {
          return;
        }
      }
    },

    async read(actor, panelId, waitSeconds) {
      let panel = await loadPanelDto(db, actor.id, panelId);
      if (panel.status === "running" && waitSeconds > 0 && !closed) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timeout);
            waiters.get(panel.id)?.delete(done);
            resolve();
          };
          const timeout = setTimeout(done, waitSeconds * 1_000);
          timeout.unref();
          const set = waiters.get(panel.id) ?? new Set();
          set.add(done);
          waiters.set(panel.id, set);
        });
        panel = await loadPanelDto(db, actor.id, panelId);
      }
      return { panel };
    },

    async settleAfterStop(panelId) {
      notifyWaiters(panelId);
      options.onRunsChanged?.();
      // One of its runs ended, whether or not that settles it.
      const [panel] = await db.select({ conversationId: panels.conversationId }).from(panels).where(eq(panels.id, panelId));
      if (panel !== undefined) options.onTasksChanged?.([panel.conversationId]);
      const settled = await trySettlePanel(db, panelId, {
        wakeDepthLimit: options.wakeDepthLimit,
        now: now(),
      });
      emitSettled(settled);
    },

    stopRuns,

    async livePanelRunIdsFor(runnerId) {
      const rows = await db
        .select({ id: panelRuns.id })
        .from(panelRuns)
        .where(and(eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running")));
      return rows.map((r) => r.id);
    },

    materialAnswered(runnerId, frame) {
      const waiting = waitingMaterials.get(frame.request_id);
      if (waiting?.runnerId === runnerId) waiting.resolve(frame);
    },

    eventReported(runnerId, frame) {
      return inRunnerOrder(runnerId, async () => {
        const updated = await db
          .update(panelRuns)
          .set({
            activitySummary: frame.summary ?? null,
            lastActivityAt:
              frame.last_activity_at !== undefined && frame.last_activity_at !== null
                ? new Date(frame.last_activity_at)
                : now(),
          })
          .where(
            and(
              eq(panelRuns.id, frame.panel_run_id),
              eq(panelRuns.runnerId, runnerId),
              eq(panelRuns.status, "running"),
            ),
          )
          .returning({
            id: panelRuns.id,
            conversationId: sql<string>`(SELECT ${panels.conversationId} FROM ${panels} WHERE ${panels.id} = ${panelRuns.panelId})`,
            summary: panelRuns.activitySummary,
            lastActivityAt: panelRuns.lastActivityAt,
          });
        for (const { id, conversationId, summary, lastActivityAt } of updated) {
          options.onRunActivity?.({ id, conversationId, activity: { summary, lastActivityAt: lastActivityAt?.toISOString() ?? null } });
        }
      });
    },

    answered(runnerId, frame) {
      return inRunnerOrder(runnerId, async () => {
        const currentNow = now();
        const recorded = await recordPanelRunAnswer(db, runnerId, frame, limitPolicy, currentNow);
        if (recorded === undefined || !recorded.trySettle) return;
        const settled = await trySettlePanel(db, recorded.panelId, {
          wakeDepthLimit: options.wakeDepthLimit,
          now: currentNow,
        });
        if (settled === undefined) options.onRunsChanged?.();
        else emitSettled(settled);
      });
    },

    ready(runnerId, features, activePanelRunIds) {
      if (features?.includes(PANEL_RUN_FEATURE) === true) capableRunners.add(runnerId);
      else capableRunners.delete(runnerId);

      return inRunnerOrder(runnerId, async () => {
        if (activePanelRunIds === undefined) return;
        const activeSet = new Set(activePanelRunIds);
        const onThisRunner = await db
          .select({ id: panelRuns.id })
          .from(panelRuns)
          .where(and(eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running")));
        const currentNow = now();
        for (const row of onThisRunner) {
          if (!activeSet.has(row.id)) {
            // oxlint-disable-next-line no-await-in-loop -- Bounded to orphaned in-flight panel runs of one reconnecting runner.
            const recorded = await recordPanelRunAnswer(
              db,
              runnerId,
              {
                type: "panel:answer",
                panel_run_id: row.id,
                outcome: "failed",
                reason: "The runner restarted while this isolated panel run was in flight.",
                ended_at: currentNow.toISOString(),
              },
              limitPolicy,
              currentNow,
            );
            if (recorded?.trySettle) {
              // oxlint-disable-next-line no-await-in-loop -- Bounded to orphaned in-flight panel runs of one reconnecting runner.
              const settled = await trySettlePanel(db, recorded.panelId, {
                wakeDepthLimit: options.wakeDepthLimit,
                now: currentNow,
              });
              if (settled === undefined) options.onRunsChanged?.();
              else emitSettled(settled);
            }
          }
        }
      });
    },

    disconnected(runnerId) {
      capableRunners.delete(runnerId);
      for (const [reqId, waiting] of waitingMaterials) {
        if (waiting.runnerId === runnerId) {
          waitingMaterials.delete(reqId);
          waiting.reject(new RunnerUnavailableError("The runner disconnected before returning git material."));
        }
      }
    },

    sweep,

    close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      for (const set of waiters.values()) for (const resolve of set) resolve();
      waiters.clear();
      for (const waiting of waitingMaterials.values()) {
        waiting.reject(new RunnerUnavailableError("Server shutting down."));
      }
      waitingMaterials.clear();
    },
  };
}
