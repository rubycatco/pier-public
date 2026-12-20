/**
 * Transactional creation of manual (`pier task review`) and automatic (`review=pr`) Task review panels (T-1229).
 */

import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { REVIEW_OUTPUT_JSON_SCHEMA } from "@pier/shared/core";
import {
  docNumberOf,
  docRef,
  OPEN_TASK_STATUSES,
  PANEL_LIMITS,
  TASK_REVIEW_LABEL,
  TASK_REVIEW_PR_VALUE,
  taskNumberOf,
  taskRef,
  type PanelDto,
  type PanelStartFrame,
  type PanelSubjectDto,
  type PanelTrigger,
  type PrStatusDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import {
  actors,
  conversations,
  docs,
  docVersions,
  messages,
  panelRuns,
  panels,
  runs,
  tasks,
} from "../db/schema.ts";
import {
  ConversationArchivedError,
  DocNotFoundError,
  InvalidRequestError,
  TaskConflictError,
  TaskNotFoundError,
  WakeRefusedError,
} from "../errors.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { taskWakeDepthLimit } from "../runs/wake.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import { loadCarriedFindings } from "./findings.ts";
import {
  allowsScopedReference,
  clipMaterial,
  composeReviewPrompt,
  expandScopedReferences,
  extractExternalUrls,
  loadChannelGuideForPanel,
  REVIEW_SYSTEM_PROMPT,
} from "./materials.ts";
import { loadPanelDto, requireTaskReviewInitiator } from "./panelView.ts";
import { selectHeterogeneousReviewSlot, type RunnerEnvironment } from "./runnerSelection.ts";

export interface PreparedCodeMaterial {
  readonly repoKey: string;
  readonly repoPath: string;
  readonly baseRef?: string | undefined;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly priorCommit?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly incrementalDiff?: string | undefined;
}

const docHome = alias(conversations, "panel_tx_doc_home");
const taskHome = alias(conversations, "panel_tx_task_home");

async function loadTaskBriefText(tx: DbTx, workroomId: string): Promise<string> {
  const rows = await tx
    .select({ seq: messages.convSeq, handle: actors.handle, content: messages.content })
    .from(messages)
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(eq(messages.conversationId, workroomId))
    .orderBy(asc(messages.convSeq))
    .limit(5);
  return rows.map((r) => `[${r.seq}] @${r.handle}: ${r.content}`).join("\n\n");
}

export async function createManualReviewInTx(
  db: DbPool,
  runnerEnv: RunnerEnvironment,
  wakeDepthLimit: number,
  currentNow: Date,
  input: {
    readonly actor: Actor;
    readonly taskId: string;
    readonly trigger: PanelTrigger;
    readonly idempotencyKey: string | undefined;
    readonly planTarget: string | undefined;
    readonly preparedCode: PreparedCodeMaterial | undefined;
  },
): Promise<{
  readonly panel: PanelDto;
  readonly replayed: boolean;
  readonly dispatches: readonly { readonly runnerId: string; readonly frame: PanelStartFrame }[];
}> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select({
        id: tasks.id,
        number: tasks.taskNumber,
        title: tasks.title,
        status: tasks.status,
        assigneeId: tasks.assigneeId,
        workroomId: tasks.workroomConversationId,
        homeId: taskHome.id,
        roomArchivedAt: conversations.archivedAt,
        homeArchivedAt: taskHome.archivedAt,
      })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .leftJoin(taskHome, eq(taskHome.id, conversations.parentConversationId))
      .where(eq(tasks.id, input.taskId))
      .for("no key update", { of: tasks });
    if (task === undefined) throw new TaskNotFoundError(input.taskId);
    const ref = taskRef(task.number);
    if (task.roomArchivedAt !== null || task.homeArchivedAt !== null) {
      throw new ConversationArchivedError(ref);
    }

    const callersRun = input.actor.run === undefined ? undefined : await holdRunLive(tx, input.actor.run.id);
    requireTaskReviewInitiator({
      actor: input.actor,
      callersRunTaskId: callersRun?.taskId,
      taskId: task.id,
      taskAssigneeId: task.assigneeId,
      ref,
    });

    const wakeDepth = wakeDepthOf(input.actor, callersRun);
    const taskLimit = taskWakeDepthLimit(wakeDepthLimit);
    if (input.actor.kind === "agent" && wakeDepth > taskLimit) {
      throw new WakeRefusedError(
        `Cannot start a Task review at hop ${callersRun?.wakeDepth ?? wakeDepth}: the Task hop limit (${taskLimit}) has been reached.`,
      );
    }

    if (input.idempotencyKey !== undefined) {
      const [existing] = await tx
        .select({ id: panels.id })
        .from(panels)
        .where(
          and(
            eq(panels.requestedBy, input.actor.id),
            eq(panels.conversationId, task.workroomId),
            eq(panels.idempotencyKey, input.idempotencyKey),
          ),
        );
      if (existing !== undefined) {
        return {
          panel: await loadPanelDto(tx, input.actor.id, existing.id),
          replayed: true,
          dispatches: [],
        };
      }
    }

    if (task.status === "done" || task.status === "canceled") {
      throw new TaskConflictError(`${ref} is ${task.status}; reopen it before running a review.`);
    }
    const [alreadyRunning] = await tx
      .select({ id: panels.id })
      .from(panels)
      .where(and(eq(panels.taskId, task.id), eq(panels.status, "running")));
    if (alreadyRunning !== undefined) {
      throw new TaskConflictError(`${ref} already has a review panel running.`);
    }

    const [assignee] =
      task.assigneeId === null
        ? []
        : await tx.select({ runtime: actors.runtime }).from(actors).where(eq(actors.id, task.assigneeId));
    const slot = await selectHeterogeneousReviewSlot(tx, runnerEnv, assignee?.runtime ?? null, currentNow);
    const guide = await loadChannelGuideForPanel(tx, input.actor.id, task.workroomId);
    const briefText = await loadTaskBriefText(tx, task.workroomId);

    let subject: PanelSubjectDto;
    let subjectKind: "plan_message" | "plan_doc" | "code";
    let sourceMessageId: string | null = null;
    let sourceDocId: string | null = null;
    let sourceDocVersion: number | null = null;
    let materialBody: string;
    let incrementalBody: string | undefined;

    if (input.planTarget !== undefined) {
      const planTrimmed = input.planTarget.trim();
      const docNum = docNumberOf(planTrimmed);
      const msgMatch = /^T-([1-9]\d{0,14}):([1-9]\d{0,9})$/i.exec(planTrimmed);

      if (docNum !== undefined) {
        const [planDoc] = await tx
          .select({
            id: docs.id,
            number: docs.docNumber,
            version: docs.currentVersion,
            homeId: docHome.id,
            homeKind: docHome.kind,
            homeArchivedAt: docHome.archivedAt,
          })
          .from(docs)
          .innerJoin(conversations, eq(conversations.id, docs.conversationId))
          .innerJoin(root, isRootOfConversation)
          .leftJoin(docHome, eq(docHome.id, conversations.parentConversationId))
          .where(and(eq(docs.docNumber, docNum), visibleTo(input.actor.id)));
        if (planDoc === undefined) throw new DocNotFoundError(planTrimmed);
        if (!allowsScopedReference(task.homeId, planDoc.homeId, planDoc.homeKind, planDoc.homeArchivedAt)) {
          throw new InvalidRequestError(
            `${docRef(planDoc.number)} belongs to another private conversation outside ${ref}'s Home.`,
          );
        }
        const [ver] = await tx
          .select({ content: docVersions.content })
          .from(docVersions)
          .where(and(eq(docVersions.docId, planDoc.id), eq(docVersions.version, planDoc.version)));
        if (ver === undefined) throw new DocNotFoundError(planTrimmed);
        const clipped = clipMaterial(ver.content, PANEL_LIMITS.planLength);
        const urls = extractExternalUrls([ver.content, briefText]);
        subjectKind = "plan_doc";
        sourceDocId = planDoc.id;
        sourceDocVersion = planDoc.version;
        materialBody = clipped.text;
        subject = {
          kind: "plan_doc",
          doc_ref: docRef(planDoc.number),
          doc_version: planDoc.version,
          ...(clipped.truncated ? { truncated: true } : {}),
          ...(guide === null ? {} : { guide: guide.ref }),
          ...(urls.length === 0 ? {} : { unfetched_urls: urls }),
        };
      } else if (msgMatch !== null) {
        const planTaskNum = taskNumberOf(`T-${msgMatch[1]}`);
        const seq = Number(msgMatch[2]);
        if (planTaskNum !== task.number) {
          throw new InvalidRequestError(
            `--plan message reference must name a message in ${ref} (such as "${ref}:${seq}") or a Doc ("D-12").`,
          );
        }
        const [planMsg] = await tx
          .select({ id: messages.id, content: messages.content })
          .from(messages)
          .where(and(eq(messages.conversationId, task.workroomId), eq(messages.convSeq, seq)));
        if (planMsg === undefined) {
          throw new InvalidRequestError(`${ref} has no message [${seq}].`);
        }
        const clipped = clipMaterial(planMsg.content, PANEL_LIMITS.planLength);
        const urls = extractExternalUrls([planMsg.content, briefText]);
        subjectKind = "plan_message";
        sourceMessageId = planMsg.id;
        materialBody = clipped.text;
        subject = {
          kind: "plan_message",
          source_ref: `${ref}:${seq}`,
          source_seq: seq,
          ...(clipped.truncated ? { truncated: true } : {}),
          ...(guide === null ? {} : { guide: guide.ref }),
          ...(urls.length === 0 ? {} : { unfetched_urls: urls }),
        };
      } else {
        throw new InvalidRequestError(
          `--plan takes either a workroom message reference ("${ref}:5") or a Doc reference ("D-12").`,
        );
      }
    } else {
      const code = input.preparedCode!;
      const urls = extractExternalUrls([briefText]);
      subjectKind = "code";
      materialBody = code.diff;
      incrementalBody = code.incrementalDiff;
      subject = {
        kind: "code",
        repo: code.repoKey,
        ...(code.baseRef === undefined ? {} : { base_ref: code.baseRef }),
        base_commit: code.baseCommit,
        head_commit: code.headCommit,
        ...(code.priorCommit === undefined ? {} : { prior_commit: code.priorCommit }),
        ...(code.prNumber === undefined ? {} : { pr_number: code.prNumber }),
        diff_truncated: code.diffTruncated,
        tests_executed: false,
        ...(guide === null ? {} : { guide: guide.ref }),
        ...(urls.length === 0 ? {} : { unfetched_urls: urls }),
      };
    }

    const carried = await loadCarriedFindings(
      tx,
      task.id,
      subjectKind === "code" ? { kind: "code", repoKey: input.preparedCode!.repoKey } : { kind: "plan" },
    );
    const expandedRefs = await expandScopedReferences(
      tx,
      input.actor.id,
      task.homeId,
      `${briefText}\n\n${subjectKind === "code" ? "" : materialBody}`,
      new Set([ref, ...(guide === null ? [] : [guide.ref.doc]), ...(subject.kind === "plan_doc" ? [subject.doc_ref] : [])]),
    );

    const { prompt, subject: persistedSubject } = composeReviewPrompt({
      taskRef: ref,
      taskTitle: task.title,
      briefText,
      subject,
      guide,
      carriedFindings: carried.carriedFindings,
      materialBody,
      incrementalBody,
      expandedRefs,
    });

    const deadlineAt = new Date(
      currentNow.getTime() + PANEL_LIMITS.runtimeTimeoutMs + PANEL_LIMITS.serverDeadlineGraceMs,
    );
    const [insertedPanel] = await tx
      .insert(panels)
      .values({
        kind: "review",
        trigger: input.trigger,
        status: "running",
        conversationId: task.workroomId,
        taskId: task.id,
        requestedBy: input.actor.id,
        idempotencyKey: input.idempotencyKey ?? null,
        wakeDepth,
        subjectKind,
        subject: persistedSubject,
        sourceMessageId,
        sourceDocId,
        sourceDocVersion,
        repoKey: input.preparedCode?.repoKey ?? null,
        repoPath: input.preparedCode?.repoPath ?? null,
        baseRef: input.preparedCode?.baseRef ?? null,
        baseCommit: input.preparedCode?.baseCommit ?? null,
        headCommit: input.preparedCode?.headCommit ?? null,
        prNumber: input.preparedCode?.prNumber ?? null,
        carriedFindings: [...carried.carriedFindings],
        createdAt: currentNow,
        deadlineAt,
      })
      .onConflictDoNothing()
      .returning({ id: panels.id });
    if (insertedPanel === undefined) {
      if (input.idempotencyKey !== undefined) {
        const [raced] = await tx
          .select({ id: panels.id })
          .from(panels)
          .where(
            and(
              eq(panels.requestedBy, input.actor.id),
              eq(panels.conversationId, task.workroomId),
              eq(panels.idempotencyKey, input.idempotencyKey),
            ),
          );
        if (raced !== undefined) {
          return {
            panel: await loadPanelDto(tx, input.actor.id, raced.id),
            replayed: true,
            dispatches: [],
          };
        }
      }
      throw new TaskConflictError(`${ref} already has a review panel running.`);
    }

    const [runRow] = await tx
      .insert(panelRuns)
      .values({
        panelId: insertedPanel.id,
        runnerId: slot.runnerId,
        ordinal: 0,
        runtime: slot.runtime,
        model: slot.defaultModel,
        priceVersion: CURRENT_PRICE_VERSION,
        status: "running",
        startedAt: currentNow,
      })
      .returning({ id: panelRuns.id });

    return {
      panel: await loadPanelDto(tx, input.actor.id, insertedPanel.id),
      replayed: false,
      dispatches: [
        {
          runnerId: slot.runnerId,
          frame: {
            type: "panel:start",
            panel_run_id: runRow!.id,
            panel_id: insertedPanel.id,
            kind: "review",
            runtime: slot.runtime,
            ...(slot.defaultModel === null ? {} : { model: slot.defaultModel }),
            system_prompt: REVIEW_SYSTEM_PROMPT,
            prompt,
            output_schema: REVIEW_OUTPUT_JSON_SCHEMA,
            timeout_ms: PANEL_LIMITS.runtimeTimeoutMs,
          },
        },
      ],
    };
  });
}

export async function createAutoPrReviewInTx(
  db: DbPool,
  runnerEnv: RunnerEnvironment,
  wakeDepthLimit: number,
  currentNow: Date,
  input: {
    readonly taskId: string;
    readonly pr: PrStatusDto;
    readonly repoKey: string;
    readonly repoPath: string;
    readonly baseRef: string | undefined;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly priorCommit: string | undefined;
    readonly diff: string;
    readonly diffTruncated: boolean;
    readonly incrementalDiff: string | undefined;
  },
): Promise<{
  readonly panelId: string;
  readonly dispatches: readonly { readonly runnerId: string; readonly frame: PanelStartFrame }[];
} | undefined> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select({
        id: tasks.id,
        number: tasks.taskNumber,
        title: tasks.title,
        status: tasks.status,
        assigneeId: tasks.assigneeId,
        workroomId: tasks.workroomConversationId,
        labels: tasks.labels,
        homeId: taskHome.id,
        roomArchivedAt: conversations.archivedAt,
        homeArchivedAt: taskHome.archivedAt,
      })
      .from(tasks)
      .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
      .leftJoin(taskHome, eq(taskHome.id, conversations.parentConversationId))
      .where(eq(tasks.id, input.taskId))
      .for("no key update", { of: tasks });

    if (
      task === undefined ||
      task.assigneeId === null ||
      !(OPEN_TASK_STATUSES as readonly string[]).includes(task.status) ||
      task.labels[TASK_REVIEW_LABEL] !== TASK_REVIEW_PR_VALUE ||
      task.roomArchivedAt !== null ||
      task.homeArchivedAt !== null
    ) {
      return undefined;
    }

    const [assignee] = await tx
      .select({ id: actors.id, kind: actors.kind, runtime: actors.runtime, archivedAt: actors.archivedAt })
      .from(actors)
      .where(eq(actors.id, task.assigneeId));
    if (assignee?.kind !== "agent" || assignee.archivedAt !== null) return undefined;

    const [lastRun] = await tx
      .select({ wakeDepth: runs.wakeDepth })
      .from(runs)
      .where(and(eq(runs.taskId, task.id), eq(runs.agentId, assignee.id)))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    const wakeDepth = (lastRun?.wakeDepth ?? 0) + 1;
    if (wakeDepth > taskWakeDepthLimit(wakeDepthLimit)) return undefined;

    const prKey = `${input.pr.repo.toLowerCase()}#${input.pr.number}`;
    const [newerHead] = await tx
      .select({ one: sql<number>`1` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, task.workroomId),
          sql`${messages.metadata} -> 'pr_result' ->> 'pr' = ${prKey}`,
          sql`${messages.metadata} -> 'pr_result' ->> 'head' <> ${input.headCommit}`,
          sql`(${messages.metadata} -> 'pr_result' ->> 'asked_at') > ${currentNow.toISOString()}`,
        ),
      )
      .limit(1);
    if (newerHead !== undefined) return undefined;

    const [runningNow] = await tx
      .select({ id: panels.id })
      .from(panels)
      .where(and(eq(panels.taskId, task.id), eq(panels.status, "running")));
    if (runningNow !== undefined) return undefined;

    const [already] = await tx
      .select({ id: panels.id })
      .from(panels)
      .where(
        and(
          eq(panels.taskId, task.id),
          eq(panels.repoKey, input.repoKey),
          eq(panels.baseCommit, input.baseCommit),
          eq(panels.headCommit, input.headCommit),
          or(eq(panels.trigger, "pr"), eq(panels.status, "completed")),
        ),
      )
      .limit(1);
    if (already !== undefined) return undefined;

    const slot = await selectHeterogeneousReviewSlot(tx, runnerEnv, assignee.runtime, currentNow);
    const ref = taskRef(task.number);
    const guide = await loadChannelGuideForPanel(tx, assignee.id, task.workroomId);
    const briefText = await loadTaskBriefText(tx, task.workroomId);
    const urls = extractExternalUrls([briefText]);
    const subject: PanelSubjectDto = {
      kind: "code",
      repo: input.repoKey,
      ...(input.baseRef === undefined ? {} : { base_ref: input.baseRef }),
      base_commit: input.baseCommit,
      head_commit: input.headCommit,
      ...(input.priorCommit === undefined ? {} : { prior_commit: input.priorCommit }),
      pr_number: input.pr.number,
      diff_truncated: input.diffTruncated,
      tests_executed: false,
      ...(guide === null ? {} : { guide: guide.ref }),
      ...(urls.length === 0 ? {} : { unfetched_urls: urls }),
    };

    const carried = await loadCarriedFindings(tx, task.id, { kind: "code", repoKey: input.repoKey });
    const expandedRefs = await expandScopedReferences(
      tx,
      assignee.id,
      task.homeId,
      briefText,
      new Set([ref, ...(guide === null ? [] : [guide.ref.doc])]),
    );
    const { prompt, subject: persistedSubject } = composeReviewPrompt({
      taskRef: ref,
      taskTitle: task.title,
      briefText,
      subject,
      guide,
      carriedFindings: carried.carriedFindings,
      materialBody: input.diff,
      incrementalBody: input.incrementalDiff,
      expandedRefs,
    });

    const deadlineAt = new Date(
      currentNow.getTime() + PANEL_LIMITS.runtimeTimeoutMs + PANEL_LIMITS.serverDeadlineGraceMs,
    );
    const [insertedPanel] = await tx
      .insert(panels)
      .values({
        kind: "review",
        trigger: "pr",
        status: "running",
        conversationId: task.workroomId,
        taskId: task.id,
        requestedBy: assignee.id,
        wakeDepth,
        subjectKind: "code",
        subject: persistedSubject,
        repoKey: input.repoKey,
        repoPath: input.repoPath,
        baseRef: input.baseRef ?? null,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        prNumber: input.pr.number,
        carriedFindings: [...carried.carriedFindings],
        createdAt: currentNow,
        deadlineAt,
      })
      .onConflictDoNothing()
      .returning({ id: panels.id });
    if (insertedPanel === undefined) return undefined;

    const [runRow] = await tx
      .insert(panelRuns)
      .values({
        panelId: insertedPanel.id,
        runnerId: slot.runnerId,
        ordinal: 0,
        runtime: slot.runtime,
        model: slot.defaultModel,
        priceVersion: CURRENT_PRICE_VERSION,
        status: "running",
        startedAt: currentNow,
      })
      .returning({ id: panelRuns.id });

    return {
      panelId: insertedPanel.id,
      dispatches: [
        {
          runnerId: slot.runnerId,
          frame: {
            type: "panel:start",
            panel_run_id: runRow!.id,
            panel_id: insertedPanel.id,
            kind: "review",
            runtime: slot.runtime,
            ...(slot.defaultModel === null ? {} : { model: slot.defaultModel }),
            system_prompt: REVIEW_SYSTEM_PROMPT,
            prompt,
            output_schema: REVIEW_OUTPUT_JSON_SCHEMA,
            timeout_ms: PANEL_LIMITS.runtimeTimeoutMs,
          },
        },
      ],
    };
  });
}
