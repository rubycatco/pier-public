/**
 * Single-settlement state machine, unified lock ordering (`tasks` -> `panels` -> `conversations`), hop-limit
 * gating, archive checks, and late token accounting for `review` panels (T-1229). The answers of `pier exec` are recorded
 * here too, and settled in execs/settleExec.ts.
 */

import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import {
  EXEC_LIMITS,
  formatDuration,
  taskRef,
  type ModelUsageDto,
  type NotWoken,
  type PanelAnswerFrame,
  type PanelConclusionDto,
  type PanelModelRunDto,
  type PanelRunStatus,
  type TokenUsage,
} from "@pier/shared/protocol";

import { humanOwnerRows } from "../auth/permissions.ts";
import { isRootOfConversation, root } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import {
  actors,
  conversations,
  panelRuns,
  panels,
  runners,
  tasks,
  type ModelTokens,
} from "../db/schema.ts";
import { madePictures, missingPictures } from "../execs/madePictures.ts";
import { trySettleExec } from "../execs/settleExec.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { accountsOn, isPresentSignIn, withoutAccountDetails } from "../runs/claudeAccounts.ts";
import {
  credentialKeyOf,
  credentialOf,
  endLimitRunOutBy,
  isLimitFailure,
  recordLimit,
  type LimitPolicy,
} from "../runs/credentialLimits.ts";
import { sayWhoWasNotWoken } from "../runs/notWoken.ts";
import { taskWakeDepthLimit, WAKES_ASSIGNEE } from "../runs/wake.ts";
import { evaluateReviewRound, loadCarriedFindings } from "./findings.ts";
import { clipMaterial, PANEL_CONCLUSION_KEY, renderPanelCardMarkdown } from "./materials.ts";

export interface StoppedPanelRun {
  readonly runnerId: string;
  readonly panelRunId: string;
}

export interface SettledPanelOutcome {
  readonly panelId: string;
  readonly conversationId: string;
  readonly taskId: string | null;
  readonly status: "completed" | "failed" | "canceled";
  readonly wakes: boolean;
  readonly traced: boolean;
  readonly inboxActorIds: readonly string[];
  readonly stoppedRuns: readonly StoppedPanelRun[];
}

function storedUsageOf(
  usage: TokenUsage,
  byModel: readonly ModelUsageDto[] | undefined,
  fallbackModel: string | null,
): {
  readonly inputNewTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number;
  readonly inputTokens: number | null;
  readonly usageByModel: readonly ModelTokens[] | null;
} {
  const unreported = new Set(usage.unreported ?? []);
  const hasInput = typeof usage.input === "number";
  const cacheRead = hasInput && unreported.has("cache_read") ? null : usage.cache_read;
  const cacheWrite = hasInput && unreported.has("cache_write") ? null : usage.cache_write;
  const totalInput = hasInput ? usage.input! : usage.input_new + usage.cache_read + usage.cache_write;
  return {
    inputNewTokens: usage.input_new,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: usage.output,
    inputTokens: hasInput ? usage.input! : null,
    usageByModel:
      byModel !== undefined && byModel.length > 0
        ? byModel.map((part) => {
            const partUnreported = new Set(part.usage.unreported ?? []);
            const partHasInput = typeof part.usage.input === "number";
            return {
              model: part.model,
              input: partHasInput ? part.usage.input! : part.usage.input_new + part.usage.cache_read + part.usage.cache_write,
              cache_read: partHasInput && partUnreported.has("cache_read") ? null : part.usage.cache_read,
              cache_write: partHasInput && partUnreported.has("cache_write") ? null : part.usage.cache_write,
              output: part.usage.output,
            };
          })
        : fallbackModel !== null && fallbackModel !== ""
          ? [
              {
                model: fallbackModel,
                input: totalInput,
                cache_read: cacheRead,
                cache_write: cacheWrite,
                output: usage.output,
              },
            ]
          : null,
  };
}

/**
 * Cancels any running review panels of a Task, and calls of `pier exec` from its workroom, in the same transaction that closes the Task (`done` / `canceled`).
 * Caller holds `tasks FOR NO KEY UPDATE` and has not yet locked conversations, preserving `tasks -> panels -> conversations`.
 */
export async function cancelRunningPanelsOfClosedTask(
  tx: DbTx,
  taskId: string,
  now: Date,
): Promise<StoppedPanelRun[]> {
  const runningPanels = await tx
    .select({ id: panels.id })
    .from(panels)
    .where(
      and(
        eq(panels.status, "running"),
        or(
          eq(panels.taskId, taskId),
          and(eq(panels.kind, "exec"), inArray(panels.conversationId, tx.select({ id: tasks.workroomConversationId }).from(tasks).where(eq(tasks.id, taskId)))),
        ),
      ),
    )
    .orderBy(asc(panels.id))
    .for("update");
  if (runningPanels.length === 0) return [];

  const panelIds = runningPanels.map((p) => p.id);
  await tx
    .update(panels)
    .set({ status: "canceled", settledAt: now })
    .where(inArray(panels.id, panelIds));

  const abortedRuns = await tx
    .update(panelRuns)
    .set({
      status: "aborted",
      failureReason: "The Task was closed before the answer came.",
      endedAt: now,
    })
    .where(and(inArray(panelRuns.panelId, panelIds), eq(panelRuns.status, "running")))
    .returning({ id: panelRuns.id, runnerId: panelRuns.runnerId });

  return abortedRuns.flatMap((row) =>
    row.runnerId === null ? [] : [{ runnerId: row.runnerId, panelRunId: row.id }],
  );
}

export async function firstOwnerId(tx: DbTx): Promise<string | undefined> {
  const [owner] = await tx
    .select({ id: actors.id })
    .from(actors)
    .where(humanOwnerRows)
    .orderBy(asc(actors.createdAt))
    .limit(1);
  if (owner !== undefined) return owner.id;
  const [human] = await tx
    .select({ id: actors.id })
    .from(actors)
    .where(eq(actors.kind, "human"))
    .orderBy(asc(actors.createdAt))
    .limit(1);
  return human?.id;
}

/** Who may cut the Task's scope: whoever made it, or the owner when that is its assignee or is archived (T-1595). */
async function whoSetsTheScope(tx: DbTx, task: { readonly createdBy: string; readonly assigneeId: string | null }, ownerId: string): Promise<string> {
  const people = await tx
    .select({ id: actors.id, handle: actors.handle, archivedAt: actors.archivedAt })
    .from(actors)
    .where(inArray(actors.id, [task.createdBy, ownerId]));
  const creator = people.find((each) => each.id === task.createdBy && each.id !== task.assigneeId && each.archivedAt === null);
  return (creator ?? people.find((each) => each.id === ownerId))!.handle;
}

/**
 * What a model called with `pier exec` wrote, as it is kept, and then the pictures it handed over; null when that is nothing.
 * Which pictures are missing is said in it, and is none by itself (`missing`). Of one that was not done and wrote nothing,
 * the pictures alone are kept: it may still hand in what it wrote.
 */
async function reportOf(tx: DbTx, frame: PanelAnswerFrame): Promise<{ readonly report: string | null; readonly missing: string }> {
  const written = clipMaterial(frame.output?.trim() ?? "", EXEC_LIMITS.reportLength).text;
  const pictures = await madePictures(tx, frame.panel_run_id);
  const missing = await missingPictures(tx, frame.panel_run_id, frame.missing_pictures);
  if (written === "" && (pictures === "" || frame.outcome !== "completed")) return { report: pictures || null, missing };
  return { report: [written, missing, pictures].filter((part) => part !== "").join("\n\n"), missing };
}

/** Why a model called with `pier exec` was not done, when its daemon gives no reason. */
const EXEC_REASONS: Readonly<Record<Exclude<PanelAnswerFrame["outcome"], "completed">, string>> = {
  timed_out: `It was not done after ${formatDuration(EXEC_LIMITS.runMs / 1_000)}.`,
  aborted: "It was stopped.",
  failed: "It failed without saying why.",
  unsupported: "Its computer could not run it.",
};

/**
 * Records a daemon's `panel:answer` on its `panel_runs` row. Late answers arriving after timeout or cancellation
 * record token usage once (`input_new_tokens IS NULL`) without reopening or re-settling the panel. Of `pier exec` they
 * also keep the report, and one that did not end by itself keeps what it had written.
 */
export async function recordPanelRunAnswer(
  db: DbPool,
  runnerId: string,
  frame: PanelAnswerFrame,
  limitPolicy: LimitPolicy,
  now: Date,
): Promise<{ readonly panelId: string; readonly trySettle: boolean } | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: panelRuns.id,
        panelId: panelRuns.panelId,
        isExec: sql<boolean>`EXISTS (SELECT 1 FROM ${panels} WHERE ${panels.id} = ${panelRuns.panelId} AND ${panels.kind} = 'exec')`,
        runtime: panelRuns.runtime,
        model: panelRuns.model,
        status: panelRuns.status,
        body: panelRuns.body,
        failureReason: panelRuns.failureReason,
        inputNewTokens: panelRuns.inputNewTokens,
        credentialKey: panelRuns.credentialKey,
        startedAt: panelRuns.startedAt,
      })
      .from(panelRuns)
      .where(and(eq(panelRuns.id, frame.panel_run_id), eq(panelRuns.runnerId, runnerId)))
      .for("update");
    if (row === undefined) return undefined;

    const endedAt =
      frame.ended_at !== undefined && !Number.isNaN(Date.parse(frame.ended_at))
        ? new Date(frame.ended_at)
        : now;
    const nextModel = frame.model !== undefined && frame.model !== "" ? frame.model : row.model;
    const recordTokens = frame.usage !== undefined && row.inputNewTokens === null;
    const tokens = recordTokens ? storedUsageOf(frame.usage!, frame.by_model, nextModel) : undefined;

    if (row.status !== "running") {
      // Nor is a report there when only its pictures came before the wait for it ended.
      const unreported = row.isExec && (row.body === null || row.body === (await madePictures(tx, row.id)));
      const late = unreported ? (await reportOf(tx, frame)).report : null;
      if (tokens !== undefined || late !== null) {
        await tx
          .update(panelRuns)
          .set({
            ...tokens,
            ...(late === null ? {} : { body: late }),
            model: nextModel,
          })
          .where(eq(panelRuns.id, row.id));
      }
      return { panelId: row.panelId, trySettle: false };
    }

    // Apply credential-limit side effects only on first processing of a live slot's answer, and never when the machine's
    // sign-in for that runtime switched to another account after the isolated session opened (`account_switched`), or
    // the Claude account it ran on is another sign-in by now.
    const on = await accountsOn(tx, runnerId);
    const said = frame.reason === undefined ? undefined : withoutAccountDetails(frame.reason, on);
    const credential = credentialOf(row.credentialKey ?? credentialKeyOf(runnerId, row.runtime), runnerId);
    if (frame.account_switched !== true && isPresentSignIn(credential, row.startedAt, on)) {
      if (isLimitFailure(frame.error_class)) {
        await recordLimit(
          tx,
          credential,
          {
            failure: frame.error_class,
            reason: said ?? frame.error_class,
            resetsAt: frame.resets_at,
            limitType: frame.limit_type,
          },
          limitPolicy,
          now,
        );
      } else if (frame.outcome === "completed") {
        // Not by a review at work since before the wait ran out.
        await endLimitRunOutBy(tx, credential.key, row.startedAt);
      }
    }

    let nextStatus: PanelRunStatus;
    let body: string | null = null;
    let failureReason: string | null = null;

    if (row.isExec) {
      const { report, missing } = await reportOf(tx, frame);
      body = report;
      // One the owner stopped may be done before it hears of it: then its report is whole.
      nextStatus = frame.outcome === "completed" ? (body === null ? "failed" : "completed") : frame.outcome === "unsupported" ? "unavailable" : frame.outcome;
      if (nextStatus !== "completed") {
        failureReason = row.failureReason ?? (frame.outcome === "completed" ? ["It ended without writing a report.", missing].join(" ").trim() : (said ?? EXEC_REASONS[frame.outcome]));
      }
    } else if (frame.outcome === "completed") {
      // `review` output is validated and reconciled against carried-forward findings under the unified panel lock.
      nextStatus = "completed";
      body = frame.output ?? "";
    } else {
      nextStatus = frame.outcome === "unsupported" ? "unavailable" : frame.outcome;
      failureReason =
        said ??
        (frame.outcome === "timed_out"
          ? "The runtime did not answer before its deadline."
          : frame.outcome === "aborted"
            ? "Stopped before completion."
            : "The runtime failed to answer.");
    }

    await tx
      .update(panelRuns)
      .set({
        status: nextStatus,
        model: nextModel,
        body,
        failureReason,
        endedAt,
        activitySummary: null,
        ...tokens,
      })
      .where(eq(panelRuns.id, row.id));

    return { panelId: row.panelId, trySettle: true };
  });
}

/**
 * Settles a `running` panel at most once into one `by_server` event card, enforcing the unified lock order:
 * `tasks` (when `task_id IS NOT NULL`) -> `panels FOR UPDATE` -> `conversations` (`lockConversationsInOrder`).
 */
export async function trySettlePanel(
  db: DbPool,
  panelId: string,
  options: {
    readonly forceTimeout?: boolean;
    readonly wakeDepthLimit: number;
    readonly now: Date;
  },
): Promise<SettledPanelOutcome | undefined> {
  const [meta] = await db
    .select({ kind: panels.kind, taskId: panels.taskId, status: panels.status })
    .from(panels)
    .where(eq(panels.id, panelId));
  if (meta === undefined || meta.status !== "running") return undefined;
  if (meta.kind === "exec") return trySettleExec(db, panelId, options);

  return db.transaction(async (tx) => {
    // 1. Lock `tasks` FIRST when this panel belongs to a Task, matching `updateTask` / `prWatch` lock order.
    const [task] =
      meta.taskId === null
        ? []
        : await tx
            .select({
              id: tasks.id,
              number: tasks.taskNumber,
              status: tasks.status,
              waitingOn: tasks.waitingOn,
              assigneeId: tasks.assigneeId,
              createdBy: tasks.createdBy,
              workroomId: tasks.workroomConversationId,
            })
            .from(tasks)
            .where(eq(tasks.id, meta.taskId))
            .for("share");

    // 2. Lock `panels` SECOND (`FOR UPDATE`) so at most one transaction can ever settle this panel.
    const [panel] = await tx
      .select()
      .from(panels)
      .where(eq(panels.id, panelId))
      .for("update");
    if (panel === undefined || panel.status !== "running") return undefined;
    if (options.forceTimeout === true && panel.deadlineAt > options.now) return undefined;

    let runRows = await tx
      .select({
        id: panelRuns.id,
        runnerId: panelRuns.runnerId,
        runnerName: runners.name,
        ordinal: panelRuns.ordinal,
        runtime: panelRuns.runtime,
        model: panelRuns.model,
        status: panelRuns.status,
        body: panelRuns.body,
        failureReason: panelRuns.failureReason,
        startedAt: panelRuns.startedAt,
        endedAt: panelRuns.endedAt,
      })
      .from(panelRuns)
      .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
      .where(eq(panelRuns.panelId, panel.id))
      .orderBy(asc(panelRuns.ordinal));

    if (runRows.length === 0) {
      if (options.forceTimeout === true) await tx.delete(panels).where(eq(panels.id, panel.id));
      return undefined;
    }

    const stillRunning = runRows.filter((r) => r.status === "running");
    if (stillRunning.length > 0 && options.forceTimeout !== true) {
      return undefined;
    }

    const stoppedRuns: StoppedPanelRun[] = [];
    if (stillRunning.length > 0) {
      for (const r of stillRunning) {
        if (r.runnerId !== null) stoppedRuns.push({ runnerId: r.runnerId, panelRunId: r.id });
      }
      await tx
        .update(panelRuns)
        .set({
          status: "timed_out",
          failureReason: "Timed out waiting for the runtime to answer before the panel deadline.",
          endedAt: options.now,
          activitySummary: null,
        })
        .where(and(eq(panelRuns.panelId, panel.id), eq(panelRuns.status, "running")));

      runRows = runRows.map((r) =>
        r.status === "running"
          ? {
              ...r,
              status: "timed_out" as const,
              failureReason: "Timed out waiting for the runtime to answer before the panel deadline.",
              endedAt: options.now,
            }
          : r,
      );
    }

    // If the Task closed while the review was in flight, cancel without posting a card.
    const taskClosed = task !== undefined && (task.status === "done" || task.status === "canceled");
    if (task === undefined || taskClosed) {
      await tx
        .update(panels)
        .set({ status: "canceled", settledAt: options.now })
        .where(eq(panels.id, panel.id));
      return {
        panelId: panel.id,
        conversationId: panel.conversationId,
        taskId: panel.taskId,
        status: "canceled",
        wakes: false,
        traced: false,
        inboxActorIds: [],
        stoppedRuns,
      };
    }

    // 3. Lock `conversations` THIRD (`lockConversationsInOrder`) and re-verify neither conversation nor parent channel is archived.
    const [convLookup] = await tx
      .select({
        id: conversations.id,
        parentId: conversations.parentConversationId,
      })
      .from(conversations)
      .where(eq(conversations.id, panel.conversationId));
    if (convLookup === undefined) {
      await tx
        .update(panels)
        .set({ status: "canceled", settledAt: options.now })
        .where(eq(panels.id, panel.id));
      return undefined;
    }

    await lockConversationsInOrder(tx, [
      convLookup.id,
      ...(convLookup.parentId === null ? [] : [convLookup.parentId]),
    ]);

    const [convState] = await tx
      .select({
        archivedAt: conversations.archivedAt,
        rootArchivedAt: root.archivedAt,
      })
      .from(conversations)
      .innerJoin(root, isRootOfConversation)
      .where(eq(conversations.id, panel.conversationId));
    if (
      convState === undefined ||
      convState.archivedAt !== null ||
      convState.rootArchivedAt !== null
    ) {
      await tx
        .update(panels)
        .set({ status: "canceled", settledAt: options.now })
        .where(eq(panels.id, panel.id));
      return {
        panelId: panel.id,
        conversationId: panel.conversationId,
        taskId: panel.taskId,
        status: "canceled",
        wakes: false,
        traced: false,
        inboxActorIds: [],
        stoppedRuns,
      };
    }

    const ownerId = (await firstOwnerId(tx)) ?? panel.requestedBy;

    const primaryRun = runRows[0];
    const carriedCtx = await loadCarriedFindings(
      tx,
      panel.taskId!,
      panel.subjectKind === "code"
        ? { kind: "code", repoKey: panel.repoKey ?? "" }
        : { kind: "plan" },
    );
    const maxFromPanel = panel.carriedFindings.reduce((acc, f) => {
      const n = /^F([1-9]\d*)$/.exec(f.id)?.[1];
      return n === undefined ? acc : Math.max(acc, Number(n));
    }, 0);
    const nextFindingNumber = Math.max(carriedCtx.nextNumber, maxFromPanel + 1);

    const evaluated = evaluateReviewRound({
      subject: panel.subject,
      carriedFindings: panel.carriedFindings,
      nextFindingNumber,
      recordedFindings: carriedCtx.recordedFindings,
      roundsSincePass: carriedCtx.roundsSincePass,
      askAboutScope: await whoSetsTheScope(tx, task, ownerId),
      runCompleted: primaryRun?.status === "completed",
      rawOutput: primaryRun?.status === "completed" ? (primaryRun.body ?? undefined) : undefined,
      runFailureReason: primaryRun?.failureReason ?? undefined,
    });

    if (primaryRun !== undefined) {
      if (evaluated.ok) {
        await tx
          .update(panelRuns)
          .set({ body: evaluated.body ?? null, failureReason: null })
          .where(eq(panelRuns.id, primaryRun.id));
      } else if (primaryRun.status === "completed") {
        await tx
          .update(panelRuns)
          .set({
            status: "failed",
            body: null,
            failureReason: evaluated.failureReason ?? "Output validation failed.",
          })
          .where(eq(panelRuns.id, primaryRun.id));
      }
    }

    const models: PanelModelRunDto[] = runRows.map((r) => {
      const effectiveStatus: PanelRunStatus =
        r.id === primaryRun?.id && !evaluated.ok && r.status === "completed" ? "failed" : r.status;
      return {
        id: r.id,
        runtime: r.runtime,
        model: r.model,
        runner_name: r.runnerName ?? null,
        status: effectiveStatus,
        ...(effectiveStatus === "completed"
          ? { body: evaluated.body ?? null }
          : { reason: evaluated.failureReason ?? r.failureReason }),
        started_at: r.startedAt.toISOString(),
        ended_at: r.endedAt?.toISOString() ?? null,
      };
    });

    const finalPanelStatus = evaluated.ok ? "completed" : "failed";
    const { verdict, openFindings, resolvedFindings } = evaluated;
    const conclusion: PanelConclusionDto = {
      panel_id: panel.id,
      kind: "review",
      trigger: panel.trigger,
      status: finalPanelStatus,
      subject: panel.subject,
      verdict: evaluated.verdict,
      summary: evaluated.summary,
      models,
      open_findings: evaluated.openFindings,
      resolved_findings: evaluated.resolvedFindings,
      ...(evaluated.recordedFindings.length === 0 ? {} : { recorded_findings: evaluated.recordedFindings }),
      ...(evaluated.scopeQuestion === undefined ? {} : { scope_question: evaluated.scopeQuestion }),
      advisory_only: true,
    };

    const markdown = renderPanelCardMarkdown(conclusion, taskRef(task.number));

    // `review`: check current Task assignee under the `tasks` lock and the hop limit.
    const [assignee] =
      task?.assigneeId === null || task?.assigneeId === undefined
        ? []
        : await tx
            .select({
              id: actors.id,
              handle: actors.handle,
              kind: actors.kind,
              archivedAt: actors.archivedAt,
            })
            .from(actors)
            .where(eq(actors.id, task.assigneeId));

    const taskLimit = taskWakeDepthLimit(options.wakeDepthLimit);
    const mayWake = panel.wakeDepth < taskLimit;
    let wakes = false;
    let traced = false;
    let notWoken: NotWoken | undefined;

    if (assignee !== undefined && assignee.kind === "agent") {
      const msg = await appendMessage(tx, {
        conversationId: panel.conversationId,
        senderId: assignee.id,
        kind: "event",
        content: markdown,
        metadata: {
          ...BY_SERVER,
          [PANEL_CONCLUSION_KEY]: conclusion,
          ...WAKES_ASSIGNEE,
        },
        wakeDepth: panel.wakeDepth,
        countsUnread: false,
        breaksFreshness: false,
      });

      if (mayWake) {
        wakes = true;
      } else {
        notWoken = await sayWhoWasNotWoken(tx, [msg.id], options.wakeDepthLimit, options.now);
        if (notWoken !== undefined) traced = true;
      }

      await tx
        .update(panels)
        .set({
          status: finalPanelStatus,
          verdict,
          openFindings,
          resolvedFindings,
          settledAt: options.now,
          settledMessageId: msg.id,
          ...(notWoken === undefined ? {} : { notWoken }),
        })
        .where(eq(panels.id, panel.id));
    } else {
      const msg = await appendMessage(tx, {
        conversationId: panel.conversationId,
        senderId: ownerId,
        kind: "event",
        content: markdown,
        metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
        wakeDepth: panel.wakeDepth,
        countsUnread: true,
        breaksFreshness: false,
      });
      await tx
        .update(panels)
        .set({
          status: finalPanelStatus,
          verdict,
          openFindings,
          resolvedFindings,
          settledAt: options.now,
          settledMessageId: msg.id,
        })
        .where(eq(panels.id, panel.id));
    }

    return {
      panelId: panel.id,
      conversationId: panel.conversationId,
      taskId: panel.taskId,
      status: finalPanelStatus,
      wakes,
      traced,
      inboxActorIds: assignee?.kind === "human" ? [assignee.id] : [panel.requestedBy],
      stoppedRuns,
    };
  });
}
