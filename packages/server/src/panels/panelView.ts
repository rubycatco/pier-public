/**
 * Read projections (`PanelDto`, `LivePanelRunDto`, `TaskActivePanelDto`), initiator permission checks, owner stop,
 * and transcript log authorization for headless panels (T-1229).
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  TASK_REVIEW_LABEL,
  TASK_REVIEW_PR_VALUE,
  taskRef,
  type LivePanelRunDto,
  type PanelDto,
  type PanelModelRunDto,
  type TaskActivePanelDto,
} from "@pier/shared/protocol";

import { isOwnerOrAdminAgent, requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import {
  actors,
  conversations,
  messages,
  panelRuns,
  panels,
  runners,
  tasks,
} from "../db/schema.ts";
import {
  ConversationNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  RunNotFoundError,
} from "../errors.ts";
import { isUuid } from "../ids.ts";
import { consultRunFields } from "./consultFields.ts";

/** Validates the `review` Task label value (`review=pr` only) and checks initiator authorization. */
export function checkReviewLabelPermission(input: {
  readonly actor: Pick<Actor, "id" | "kind">;
  readonly nextReviewLabel: string | undefined;
  readonly previousReviewLabel: string | undefined;
  readonly allowedForAgent: boolean;
  readonly taskDisplay: string;
}): void {
  if (input.nextReviewLabel === input.previousReviewLabel) return;
  if (input.nextReviewLabel !== undefined && input.nextReviewLabel !== TASK_REVIEW_PR_VALUE) {
    throw new InvalidRequestError(
      `Label "${TASK_REVIEW_LABEL}" only accepts "${TASK_REVIEW_PR_VALUE}" (or remove it with --no-label ${TASK_REVIEW_LABEL}).`,
    );
  }
  if (input.actor.kind === "agent" && !input.allowedForAgent) {
    throw new ForbiddenError(
      `Only a person who sees ${input.taskDisplay}, or ${input.taskDisplay}'s own assigned Task Run, can change "${TASK_REVIEW_LABEL}=${TASK_REVIEW_PR_VALUE}".`,
    );
  }
}

export function requireTaskReviewInitiator(input: {
  readonly actor: Pick<Actor, "id" | "kind">;
  readonly callersRunTaskId: string | null | undefined;
  readonly taskId: string;
  readonly taskAssigneeId: string | null;
  readonly ref: string;
}): void {
  if (input.actor.kind === "human") return;
  if (input.callersRunTaskId === input.taskId && input.taskAssigneeId === input.actor.id) return;
  throw new ForbiddenError(
    `Only a person who sees ${input.ref}, or ${input.ref}'s own assigned Task Run, can start a review on ${input.ref}.`,
  );
}

const settledMsg = alias(messages, "panel_settled_msg");

export async function loadPanelDto(
  executor: DbPool | DbTx,
  actorId: string,
  panelId: string,
): Promise<PanelDto> {
  if (!isUuid(panelId)) throw new ConversationNotFoundError(panelId, `Panel ${panelId} was not found`);
  const [row] = await executor
    .select({
      id: panels.id,
      kind: panels.kind,
      trigger: panels.trigger,
      status: panels.status,
      conversationId: conversations.id,
      conversationKind: conversations.kind,
      conversationName: conversations.name,
      conversationTarget: targetFor(actorId),
      conversationArchivedAt: conversations.archivedAt,
      rootArchivedAt: root.archivedAt,
      taskNumber: tasks.taskNumber,
      requestedByHandle: actors.handle,
      subject: panels.subject,
      verdict: panels.verdict,
      openFindings: panels.openFindings,
      resolvedFindings: panels.resolvedFindings,
      messageSeq: settledMsg.convSeq,
      createdAt: panels.createdAt,
      deadlineAt: panels.deadlineAt,
      settledAt: panels.settledAt,
      notWoken: panels.notWoken,
    })
    .from(panels)
    .innerJoin(conversations, eq(conversations.id, panels.conversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(actors, eq(actors.id, panels.requestedBy))
    .leftJoin(tasks, eq(tasks.id, panels.taskId))
    .leftJoin(settledMsg, eq(settledMsg.id, panels.settledMessageId))
    .where(and(eq(panels.id, panelId.toLowerCase()), visibleTo(actorId)));

  if (row === undefined) {
    throw new ConversationNotFoundError(panelId, `Panel ${panelId} was not found`);
  }

  const runRows = await executor
    .select({
      id: panelRuns.id,
      runtime: panelRuns.runtime,
      model: panelRuns.model,
      runnerName: runners.name,
      status: panelRuns.status,
      position: panelRuns.position,
      flipCondition: panelRuns.flipCondition,
      body: panelRuns.body,
      failureReason: panelRuns.failureReason,
      startedAt: panelRuns.startedAt,
      endedAt: panelRuns.endedAt,
      ordinal: panelRuns.ordinal,
      session: panelRuns.session,
      inputTokens: panelRuns.inputTokens,
      inputNewTokens: panelRuns.inputNewTokens,
      cacheReadTokens: panelRuns.cacheReadTokens,
      cacheWriteTokens: panelRuns.cacheWriteTokens,
      outputTokens: panelRuns.outputTokens,
    })
    .from(panelRuns)
    .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
    .where(eq(panelRuns.panelId, row.id))
    .orderBy(asc(panelRuns.ordinal));
  if (runRows.length === 0) {
    throw new ConversationNotFoundError(panelId, `Panel ${panelId} was not found`);
  }

  const models: PanelModelRunDto[] = runRows.map((r) => ({
    id: r.id,
    runtime: r.runtime,
    model: r.model,
    runner_name: r.runnerName ?? null,
    status: r.status,
    ...(r.status === "completed"
      ? {
          ...(r.position === null ? {} : { position: r.position }),
          ...(r.flipCondition === null ? {} : { flip_condition: r.flipCondition }),
          ...(r.body === null ? {} : { body: r.body }),
        }
      : r.failureReason === null
        ? {}
        : { reason: r.failureReason }),
    started_at: r.startedAt.toISOString(),
    ended_at: r.endedAt?.toISOString() ?? null,
    ...(row.subject.kind === "question" ? consultRunFields(row.subject, r) : {}),
  }));

  const archivedAt = row.conversationArchivedAt ?? row.rootArchivedAt;
  return {
    id: row.id,
    kind: row.kind,
    trigger: row.trigger,
    status: row.status,
    conversation: {
      id: row.conversationId,
      kind: row.conversationKind,
      name: row.conversationName,
      target: row.conversationTarget,
      ...(archivedAt === null ? {} : { archived_at: archivedAt.toISOString() }),
    },
    task_ref: row.taskNumber === null ? null : taskRef(row.taskNumber),
    requested_by: row.requestedByHandle,
    subject: row.subject,
    ...(row.verdict === null ? {} : { verdict: row.verdict }),
    models,
    ...(row.openFindings === null ? {} : { open_findings: row.openFindings }),
    ...(row.resolvedFindings === null ? {} : { resolved_findings: row.resolvedFindings }),
    message_seq: row.messageSeq ?? null,
    created_at: row.createdAt.toISOString(),
    deadline_at: row.deadlineAt.toISOString(),
    settled_at: row.settledAt?.toISOString() ?? null,
    ...(row.notWoken === null ? {} : { not_woken: row.notWoken }),
  };
}

/** Lists in-flight `panel_runs` for `GET /api/runs` (`RunsResponse.panels`), redacting conversations hidden from `actor`. */
export async function listLivePanelRuns(
  db: DbPool,
  actorId: string,
  localRunnerIds?: readonly string[],
): Promise<LivePanelRunDto[]> {
  if (localRunnerIds?.length === 0) return [];
  const rows = await db
    .select({
      id: panelRuns.id,
      panelId: panels.id,
      kind: panels.kind,
      trigger: panels.trigger,
      runtime: panelRuns.runtime,
      model: panelRuns.model,
      runnerId: runners.id,
      runnerName: runners.name,
      startedAt: panelRuns.startedAt,
      activitySummary: panelRuns.activitySummary,
      lastActivityAt: panelRuns.lastActivityAt,
      conversationId: conversations.id,
      conversationKind: conversations.kind,
      conversationName: conversations.name,
      conversationTarget: targetFor(actorId),
      conversationVisible: sql<boolean>`${visibleTo(actorId)}`,
      taskNumber: tasks.taskNumber,
    })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .innerJoin(runners, eq(runners.id, panelRuns.runnerId))
    .innerJoin(conversations, eq(conversations.id, panels.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(tasks, eq(tasks.id, panels.taskId))
    .where(
      and(
        eq(panelRuns.status, "running"),
        eq(panels.status, "running"),
        localRunnerIds === undefined ? undefined : inArray(panelRuns.runnerId, [...localRunnerIds]),
      ),
    )
    .orderBy(asc(panelRuns.startedAt));

  return rows.map((row) => ({
    id: row.id,
    panel_id: row.panelId,
    kind: row.kind,
    trigger: row.trigger,
    runtime: row.runtime,
    model: row.model,
    runner_id: row.runnerId,
    runner_name: row.runnerName,
    conversation: row.conversationVisible
      ? {
          id: row.conversationId,
          kind: row.conversationKind,
          name: row.conversationName,
          target: row.conversationTarget,
        }
      : null,
    task_ref: row.conversationVisible && row.taskNumber !== null ? taskRef(row.taskNumber) : null,
    started_at: row.startedAt.toISOString(),
    activity: row.conversationVisible ? row.activitySummary : null,
    last_activity_at: row.conversationVisible ? (row.lastActivityAt?.toISOString() ?? null) : null,
  }));
}

/** In-flight review panels indexed by `tasks.id` for `TaskDto.active_panel` and `taskView` / `ball`. */
export async function activePanelsOfTasks(
  db: DbPool,
  taskIds: readonly string[],
): Promise<Map<string, TaskActivePanelDto>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db
    .select({
      taskId: panels.taskId,
      panelId: panels.id,
      trigger: panels.trigger,
      runtime: panelRuns.runtime,
      startedAt: panels.createdAt,
    })
    .from(panels)
    .innerJoin(panelRuns, and(eq(panelRuns.panelId, panels.id), eq(panelRuns.ordinal, 0)))
    .where(and(inArray(panels.taskId, [...taskIds]), eq(panels.status, "running")));

  const byTask = new Map<string, TaskActivePanelDto>();
  for (const row of rows) {
    if (row.taskId === null) continue;
    byTask.set(row.taskId, {
      id: row.panelId,
      trigger: row.trigger,
      runtime: row.runtime,
      started_at: row.startedAt.toISOString(),
    });
  }
  return byTask;
}

/**
 * Authorizes reading `<pierHome>/transcripts/<panelRunId>.jsonl` via `GET /api/runs/:id/logs`: requires
 * `isOwnerOrAdminAgent(actor)` AND `visibleTo(actor.id)` on the panel's conversation so an admin agent outside a
 * private channel cannot read transcripts from that private channel.
 */
export async function lookupPanelRunForLogs(
  db: DbPool,
  actor: Actor,
  panelRunId: string,
): Promise<{ readonly runnerId: string; readonly runnerName: string } | undefined> {
  if (!isOwnerOrAdminAgent(actor)) return undefined;
  if (!isUuid(panelRunId)) return undefined;
  const [found] = await db
    .select({
      runnerId: runners.id,
      runnerName: runners.name,
      visible: sql<boolean>`${visibleTo(actor.id)}`,
    })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .innerJoin(runners, eq(runners.id, panelRuns.runnerId))
    .innerJoin(conversations, eq(conversations.id, panels.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(eq(panelRuns.id, panelRunId.toLowerCase()));
  if (found === undefined || !found.visible) return undefined;
  return { runnerId: found.runnerId, runnerName: found.runnerName };
}

/** Owner-only stop of an in-flight `panel_run` via `POST /api/runs/:id/stop`, respecting `tasks -> panels` lock order. */
export async function stopPanelRunAsked(
  db: DbPool,
  actor: Actor,
  panelRunId: string,
  now = new Date(),
): Promise<
  | {
      readonly id: string;
      readonly panelId: string;
      readonly runnerId: string | null;
      readonly canceledPanelConversationId: string | null;
      readonly settleRemaining: boolean;
    }
  | undefined
> {
  requireOwner(actor, "Only an owner can stop a Run");
  if (!isUuid(panelRunId)) return undefined;
  const id = panelRunId.toLowerCase();
  const [lookup] = await db
    .select({ panelId: panelRuns.panelId, taskId: panels.taskId })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .where(eq(panelRuns.id, id));
  if (lookup === undefined) return undefined;

  return db.transaction(async (tx) => {
    if (lookup.taskId !== null) {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, lookup.taskId)).for("share");
    }
    const [panel] = await tx
      .select({ id: panels.id, status: panels.status, conversationId: panels.conversationId })
      .from(panels)
      .where(eq(panels.id, lookup.panelId))
      .for("update");
    if (panel === undefined) throw new RunNotFoundError(panelRunId);

    const [run] = await tx
      .select({ id: panelRuns.id, status: panelRuns.status, runnerId: panelRuns.runnerId })
      .from(panelRuns)
      .where(eq(panelRuns.id, id))
      .for("update");
    if (run === undefined) return undefined;

    if (run.status === "running") {
      await tx
        .update(panelRuns)
        .set({
          status: "aborted",
          failureReason: "Stopped by the workspace owner.",
          endedAt: now,
          activitySummary: null,
        })
        .where(eq(panelRuns.id, run.id));
    }

    if (panel.status !== "running") {
      return {
        id: run.id,
        panelId: panel.id,
        runnerId: run.runnerId,
        canceledPanelConversationId: null,
        settleRemaining: false,
      };
    }

    const siblings = await tx
      .select({ status: panelRuns.status })
      .from(panelRuns)
      .where(eq(panelRuns.panelId, panel.id));

    const anyRunning = siblings.some((s) => s.status === "running");
    const anyCompleted = siblings.some((s) => s.status === "completed");
    if (!anyRunning && !anyCompleted) {
      await tx
        .update(panels)
        .set({ status: "canceled", settledAt: now })
        .where(eq(panels.id, panel.id));
      return {
        id: run.id,
        panelId: panel.id,
        runnerId: run.runnerId,
        canceledPanelConversationId: panel.conversationId,
        settleRemaining: false,
      };
    }

    return {
      id: run.id,
      panelId: panel.id,
      runnerId: run.runnerId,
      canceledPanelConversationId: null,
      settleRemaining: !anyRunning,
    };
  });
}
