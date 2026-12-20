/**
 * Transactional creation of blind multi-model discussion panels (`pier discuss '#channel:<seq>'`, T-1229).
 *
 * Operates only on an existing channel message, creates its Thread with `deferFollow: true` so only people (and zero
 * bots) follow the Thread, posts zero top-level channel messages, and wakes zero channel watchers.
 */

import { and, asc, eq, inArray, or } from "drizzle-orm";

import { DISCUSS_OUTPUT_JSON_SCHEMA } from "@pier/shared/core";
import {
  PANEL_LIMITS,
  type DiscussRequestBody,
  type PanelDto,
  type PanelStartFrame,
  type PanelSubjectDto,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import {
  ensureThreadForMessage,
  parseTarget,
  threadRootMessage,
} from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { actors, conversations, messages, panelRuns, panels } from "../db/schema.ts";
import { ConversationArchivedError, InvalidRequestError, TaskConflictError, WakeRefusedError } from "../errors.ts";
import { mentionAllOf } from "../messages/mentionAll.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { taskWakeDepthLimit } from "../runs/wake.ts";
import { CURRENT_PRICE_VERSION } from "../usage/prices.ts";
import {
  composeDiscussPrompt,
  DISCUSS_SYSTEM_PROMPT,
  expandScopedReferences,
  extractExternalUrls,
  loadChannelGuideForPanel,
} from "./materials.ts";
import { loadPanelDto } from "./panelView.ts";
import { selectDiscussSlots, type RunnerEnvironment } from "./runnerSelection.ts";
import type { StoppedPanelRun } from "./settlePanel.ts";

export async function createDiscussPanelInTx(
  db: DbPool,
  runnerEnv: RunnerEnvironment,
  wakeDepthLimit: number,
  currentNow: Date,
  actor: Actor,
  targetText: string,
  body: DiscussRequestBody,
): Promise<{
  readonly panel: PanelDto;
  readonly replayed: boolean;
  readonly dispatches: readonly { readonly runnerId: string; readonly frame: PanelStartFrame }[];
}> {
  let parsedTarget;
  try {
    parsedTarget = parseTarget(targetText);
  } catch {
    throw new InvalidRequestError("Pass an existing channel message target such as '#general:12'.");
  }
  if (parsedTarget.type !== "thread" || parsedTarget.handle !== undefined) {
    throw new InvalidRequestError(
      "pier discuss takes an existing channel message target ('#channel:<seq>'), not a top-level channel, DM, Task, or Doc.",
    );
  }

  return db.transaction(async (tx) => {
    const callersRun = actor.run === undefined ? undefined : await holdRunLive(tx, actor.run.id);
    const wakeDepth = wakeDepthOf(actor, callersRun);
    const taskLimit = taskWakeDepthLimit(wakeDepthLimit);
    if (actor.kind === "agent" && wakeDepth > taskLimit) {
      throw new WakeRefusedError(
        `Cannot start a panel at hop ${callersRun?.wakeDepth ?? wakeDepth}: the hop limit (${taskLimit}) has been reached.`,
      );
    }

    const { parent, message } = await threadRootMessage(tx, actor.id, parsedTarget);
    if (parent.kind !== "channel" && parent.kind !== "private") {
      throw new InvalidRequestError(
        "pier discuss takes an existing channel message target ('#channel:<seq>'), not a DM, Task, or Doc.",
      );
    }
    const ensured = await ensureThreadForMessage(tx, parent.id, message, { deferFollow: true });
    // Always lock both the thread and parent channel (`L5`) and re-verify `archivedAt === null` under the lock, even
    // when `ensured.created` is true, so a concurrent `archiveChannel` cannot race with a first-thread discussion.
    await lockConversationsInOrder(tx, [ensured.id, parent.id]);
    const [liveParent] = await tx
      .select({ archivedAt: conversations.archivedAt })
      .from(conversations)
      .where(eq(conversations.id, parent.id));
    if (liveParent === undefined || liveParent.archivedAt !== null) {
      throw new ConversationArchivedError(parent.target);
    }
    if (ensured.created) {
      const [msgMeta] = await tx
        .select({ mentions: messages.mentions, metadata: messages.metadata })
        .from(messages)
        .where(eq(messages.id, message.id));
      const namedIds = msgMeta === undefined ? [] : (mentionAllOf(msgMeta.metadata)?.named ?? msgMeta.mentions);
      const candidateIds = [...new Set([message.senderId, ...namedIds, ...(actor.kind === "human" ? [actor.id] : [])])];
      const humans =
        candidateIds.length === 0
          ? []
          : await tx
              .select({ id: actors.id })
              .from(actors)
              .where(and(inArray(actors.id, candidateIds), eq(actors.kind, "human")));
      if (humans.length > 0) {
        await follow(tx, humans.map((h) => h.id), ensured.id);
      }
    }

    if (body.idempotency_key !== undefined) {
      const [existing] = await tx
        .select({ id: panels.id })
        .from(panels)
        .where(
          and(
            eq(panels.requestedBy, actor.id),
            eq(panels.conversationId, ensured.id),
            eq(panels.idempotencyKey, body.idempotency_key),
          ),
        );
      if (existing !== undefined) {
        return {
          panel: await loadPanelDto(tx, actor.id, existing.id),
          replayed: true,
          dispatches: [],
        };
      }
    }

    const [alreadyRunning] = await tx
      .select({ id: panels.id })
      .from(panels)
      .where(and(eq(panels.conversationId, ensured.id), eq(panels.kind, "discuss"), eq(panels.status, "running")));
    if (alreadyRunning !== undefined) {
      throw new TaskConflictError(`A multi-model discussion is already running in ${parent.target}:${parsedTarget.seq}.`);
    }

    const slots = await selectDiscussSlots(tx, runnerEnv, currentNow);
    const [rootMsg] = await tx
      .select({ content: messages.content, handle: actors.handle })
      .from(messages)
      .innerJoin(actors, eq(actors.id, messages.senderId))
      .where(eq(messages.id, message.id));
    if (rootMsg === undefined) throw new InvalidRequestError("Target message is missing.");

    const threadReplies = ensured.created
      ? []
      : await tx
          .select({ seq: messages.convSeq, handle: actors.handle, content: messages.content })
          .from(messages)
          .innerJoin(actors, eq(actors.id, messages.senderId))
          .where(and(eq(messages.conversationId, ensured.id), eq(messages.kind, "chat")))
          .orderBy(asc(messages.convSeq))
          .limit(30);

    const guide = await loadChannelGuideForPanel(tx, actor.id, ensured.id);
    const sourceTarget = `${parent.target}:${parsedTarget.seq}`;
    const combinedText = [rootMsg.content, ...threadReplies.map((r) => r.content)].join("\n\n");
    const unfetchedUrls = extractExternalUrls([combinedText]);
    const expandedRefs = await expandScopedReferences(
      tx,
      actor.id,
      parent.id,
      combinedText,
      new Set([sourceTarget, ...(guide === null ? [] : [guide.ref.doc])]),
    );

    const subject: PanelSubjectDto = {
      kind: "message",
      source_target: sourceTarget,
      source_seq: parsedTarget.seq,
      ...(guide === null ? {} : { guide: guide.ref }),
      ...(unfetchedUrls.length === 0 ? {} : { unfetched_urls: unfetchedUrls }),
    };

    const deadlineAt = new Date(
      currentNow.getTime() + PANEL_LIMITS.runtimeTimeoutMs + PANEL_LIMITS.serverDeadlineGraceMs,
    );
    const [insertedPanel] = await tx
      .insert(panels)
      .values({
        kind: "discuss",
        trigger: "manual",
        status: "running",
        conversationId: ensured.id,
        taskId: null,
        requestedBy: actor.id,
        idempotencyKey: body.idempotency_key ?? null,
        wakeDepth,
        subjectKind: "message",
        subject,
        sourceMessageId: message.id,
        createdAt: currentNow,
        deadlineAt,
      })
      .onConflictDoNothing()
      .returning({ id: panels.id });
    if (insertedPanel === undefined) {
      if (body.idempotency_key !== undefined) {
        const [raced] = await tx
          .select({ id: panels.id })
          .from(panels)
          .where(
            and(
              eq(panels.requestedBy, actor.id),
              eq(panels.conversationId, ensured.id),
              eq(panels.idempotencyKey, body.idempotency_key),
            ),
          );
        if (raced !== undefined) {
          return {
            panel: await loadPanelDto(tx, actor.id, raced.id),
            replayed: true,
            dispatches: [],
          };
        }
      }
      throw new TaskConflictError(`A multi-model discussion is already running in ${parent.target}:${parsedTarget.seq}.`);
    }

    const prompt = composeDiscussPrompt({
      sourceTarget,
      rootAuthor: rootMsg.handle,
      rootContent: rootMsg.content,
      threadMessages: threadReplies,
      guide,
      expandedRefs,
      unfetchedUrls,
    });

    const dispatches: { readonly runnerId: string; readonly frame: PanelStartFrame }[] = [];
    for (const [ordinal, slot] of slots.entries()) {
      if (slot.available) {
        // oxlint-disable-next-line no-await-in-loop -- Bounded to 2 invited runtimes (claude, codex).
        const [runRow] = await tx
          .insert(panelRuns)
          .values({
            panelId: insertedPanel.id,
            runnerId: slot.runnerId,
            ordinal,
            runtime: slot.runtime,
            model: slot.defaultModel,
            priceVersion: CURRENT_PRICE_VERSION,
            status: "running",
            startedAt: currentNow,
          })
          .returning({ id: panelRuns.id });
        dispatches.push({
          runnerId: slot.runnerId,
          frame: {
            type: "panel:start",
            panel_run_id: runRow!.id,
            panel_id: insertedPanel.id,
            kind: "discuss",
            runtime: slot.runtime,
            ...(slot.defaultModel === null ? {} : { model: slot.defaultModel }),
            system_prompt: DISCUSS_SYSTEM_PROMPT,
            prompt,
            output_schema: DISCUSS_OUTPUT_JSON_SCHEMA,
            timeout_ms: PANEL_LIMITS.runtimeTimeoutMs,
          },
        });
      } else {
        // oxlint-disable-next-line no-await-in-loop -- Bounded to 2 invited runtimes (claude, codex).
        await tx.insert(panelRuns).values({
          panelId: insertedPanel.id,
          runnerId: null,
          ordinal,
          runtime: slot.runtime,
          model: null,
          priceVersion: CURRENT_PRICE_VERSION,
          status: "unavailable",
          failureReason: slot.reason,
          startedAt: currentNow,
          endedAt: currentNow,
        });
      }
    }

    return {
      panel: await loadPanelDto(tx, actor.id, insertedPanel.id),
      replayed: false,
      dispatches,
    };
  });
}

/**
 * Cancels running `discuss` panels in a channel or its threads before `lockConversationsInOrder` during channel archive,
 * preserving `panels FOR UPDATE -> conversations` lock order.
 */
export async function cancelRunningPanelsOfArchivedChannel(
  tx: DbTx,
  channelId: string,
  now: Date,
  options: { readonly skipLocked?: boolean } = {},
): Promise<StoppedPanelRun[]> {
  const inChannelOrThreads = tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      or(
        eq(conversations.id, channelId),
        and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, channelId)),
      ),
    );

  const running = await tx
    .select({ id: panels.id })
    .from(panels)
    .where(and(inArray(panels.conversationId, inChannelOrThreads), eq(panels.status, "running")))
    .orderBy(asc(panels.id))
    .for("update", options.skipLocked === true ? { skipLocked: true } : undefined);
  if (running.length === 0) return [];

  const panelIds = running.map((p) => p.id);
  await tx
    .update(panels)
    .set({ status: "canceled", settledAt: now })
    .where(inArray(panels.id, panelIds));

  const aborted = await tx
    .update(panelRuns)
    .set({
      status: "aborted",
      failureReason: "The channel was archived before the discussion finished.",
      endedAt: now,
      activitySummary: null,
    })
    .where(and(inArray(panelRuns.panelId, panelIds), eq(panelRuns.status, "running")))
    .returning({ id: panelRuns.id, runnerId: panelRuns.runnerId });

  return aborted.flatMap((r) => (r.runnerId === null ? [] : [{ runnerId: r.runnerId, panelRunId: r.id }]));
}
