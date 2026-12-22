/**
 * `pier consult` (T-1386): an agent's Run asks advisors of its channel for a second opinion. Only an agent's Run may
 * ask; its own conversation decides the channel, and so the advisors, and is where the consult is recorded: for a Run
 * in a channel itself, the thread of the message its turn answers, when one did wake it (T-1403). A consult
 * is a panel of kind `consult`: one `panel_runs` row per advisor asked, each on the machine `consultRunners.ts` picks,
 * blind to the others. The files sent with the question go to the advisors only; `panels.subject` keeps the question,
 * the files' names and lengths, and the advisors as they were set. When every advisor has answered, one event in the
 * conversation says who asked whom and what it spent (`consultSettle.ts`); it wakes nobody.
 */

import { randomUUID } from "node:crypto";

import { and, eq, gt, lte, ne, or } from "drizzle-orm";

import {
  PANEL_LIMITS,
  type ChannelAdvisorDto,
  type ConsultRequestBody,
  type ConsultSubjectDto,
  type PanelDto,
  type PanelStartFrame,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { ensureThreadForMessage, isRootOfConversation, isThreadDeleted, root, visibleTo } from "../conversations/access.ts";
import { threadDeletedText } from "../conversations/threadDeletedMark.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages, obligations, panelRuns, panels, runs } from "../db/schema.ts";
import {
  ConversationArchivedError,
  ConversationNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  RunnerUnavailableError,
  TaskConflictError,
} from "../errors.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { selectConsultSlot, type ConsultRunnerEnvironment, type ConsultSlot } from "./consultRunners.ts";
import { loadPanelDto } from "./panelView.ts";

/** What every advisor is told, the same for every question so the session's start stays in the prompt cache. */
export const CONSULT_SYSTEM_PROMPT = [
  "You are an advisor. An AI agent working in Pier, a workspace where people and AI agents work together, asks you for a second opinion.",
  "You see only what the agent sends you: no files, tools, network or anything else of Pier. It may come back with follow-up questions in this conversation.",
  "Answer the question directly and lead with your conclusion. Say plainly where you disagree with the agent or see a risk it missed, and what would change your mind.",
  "When what you were given is not enough to answer, say what is missing instead of guessing. Write plain Markdown, without preamble.",
].join("\n\n");

/** The question as an advisor reads it: who asks, from where, and the files after it. */
export function consultPrompt(asker: string, channel: string, body: Pick<ConsultRequestBody, "question" | "files">): string {
  const files = (body.files ?? []).map((file) => `<file name=${JSON.stringify(file.name)}>\n${file.text}\n</file>`);
  return [`${asker} asks, working in ${channel}:`, "", body.question, ...(files.length === 0 ? [] : ["", ...files])].join("\n");
}

/** The channel whose advisors answer in `conversation`: itself, or the channel a thread, Task or Doc is in. */
async function channelOf(tx: DbTx, actor: Actor, conversationId: string) {
  const [place] = await tx
    .select({
      id: conversations.id,
      archivedAt: conversations.archivedAt,
      rootId: root.id,
      rootKind: root.kind,
      rootName: root.name,
      rootArchivedAt: root.archivedAt,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(conversations.id, conversationId), visibleTo(actor.id)));
  if (place === undefined) throw new ForbiddenError("Your Run's conversation is not one you can see.");
  if ((place.rootKind !== "channel" && place.rootKind !== "private") || place.rootName === null) {
    throw new InvalidRequestError(
      place.rootKind === "dm"
        ? "A direct conversation has no advisors: pier consult works in a channel, its threads, and Tasks and Docs whose Home is a channel."
        : `This ${place.rootKind === "task" ? "Task" : "Doc"} has no Home channel, so no advisors: pier consult works in a channel, its threads, and Tasks and Docs whose Home is a channel.`,
    );
  }
  return place as typeof place & { readonly rootName: string };
}

/**
 * The message of the channel the Run's turn now in flight answers (T-1403): what called on the agent there in what the
 * turn was given, its own `pier wake` apart. A message of a channel is answered in its thread, so the consult for it
 * goes there too. Only when there is exactly one: with none, or several, which one it is for cannot be told, and the
 * consult stays in the channel itself.
 */
async function messageTurnAnswers(tx: DbTx, agentId: string, runId: string, channelId: string) {
  const [turn] = await tx.select({ from: runs.turnFrom, pending: runs.pendingDeliveries }).from(runs).where(eq(runs.id, runId));
  const given = turn?.pending[channelId]?.delivered;
  if (turn === undefined || given === undefined) return undefined;
  // One row per message and agent (`uq_obligations_debtor_cause`), settled or not: replying in the thread settles it.
  const calling = await tx
    .select({ id: messages.id, senderId: messages.senderId })
    .from(obligations)
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .where(
      and(
        eq(obligations.debtorId, agentId),
        eq(obligations.conversationId, channelId),
        gt(obligations.causeSeq, turn.from ?? 0),
        lte(obligations.causeSeq, given),
        ne(obligations.reason, "own_wake"),
      ),
    )
    .limit(2);
  return calling.length === 1 ? calling[0] : undefined;
}

/**
 * The consult the agent already asked with this key from its Run's conversation: there, or in a thread of it when that
 * is a channel. The turn may have been given another message since, which changes where a consult goes (Codex on PR #665).
 */
async function earlierConsult(tx: DbTx, agentId: string, runsInId: string, key: string): Promise<string | undefined> {
  const [earlier] = await tx
    .select({ id: panels.id })
    .from(panels)
    .innerJoin(conversations, eq(conversations.id, panels.conversationId))
    .where(
      and(
        eq(panels.requestedBy, agentId),
        eq(panels.kind, "consult"),
        eq(panels.idempotencyKey, key),
        or(eq(conversations.id, runsInId), and(eq(conversations.kind, "thread"), eq(conversations.parentConversationId, runsInId))),
      ),
    )
    .limit(1);
  return earlier?.id;
}

/** Advisors asked: those named, all of them, or the first. */
function chosenAdvisors(channel: string, advisors: readonly ChannelAdvisorDto[], body: ConsultRequestBody): ChannelAdvisorDto[] {
  if (advisors.length === 0) {
    throw new InvalidRequestError(`#${channel} has no advisors: the owner adds them in the channel's settings.`);
  }
  if (body.all === true) return [...advisors];
  if (body.advisors === undefined) return [advisors[0]!];
  const names = [...new Set(body.advisors)];
  const unknown = names.filter((name) => !advisors.some((advisor) => advisor.name === name));
  if (unknown.length > 0) {
    const listed = advisors.map((advisor, i) => `${advisor.name} (${advisor.runtime}${advisor.model === null ? "" : ` · ${advisor.model}`}${i === 0 ? ", default" : ""})`);
    throw new InvalidRequestError(`#${channel} has no advisor named ${unknown.join(", ")}. Its advisors: ${listed.join(", ")}.`);
  }
  return names.map((name) => advisors.find((advisor) => advisor.name === name)!);
}

const consultRunning = (panelId: string | undefined): TaskConflictError =>
  new TaskConflictError(
    `A consult of yours is already running in this conversation. Wait for its answers${panelId === undefined ? "" : ` with pier consult --panel ${panelId}`}, then ask again.`,
  );

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "23505";

export async function createConsult(
  db: DbPool,
  env: ConsultRunnerEnvironment,
  now: Date,
  actor: Actor,
  body: ConsultRequestBody,
): Promise<{
  readonly panel: PanelDto;
  readonly replayed: boolean;
  readonly dispatches: readonly { readonly runnerId: string; readonly frame: PanelStartFrame }[];
}> {
  if (actor.kind !== "agent" || actor.run === undefined) {
    throw new ForbiddenError("pier consult is an agent's tool, run from its own Run. To hear an advisor, ask an agent to consult one.");
  }
  const runId = actor.run.id;
  try {
    return await db.transaction(async (tx) => {
      const run = await holdRunLive(tx, runId);
      const runsIn = await channelOf(tx, actor, run.targetConversationId);
      const replay = async () => {
        const earlier = body.idempotency_key === undefined ? undefined : await earlierConsult(tx, actor.id, runsIn.id, body.idempotency_key);
        return earlier === undefined ? undefined : { panel: await loadPanelDto(tx, actor.id, earlier), replayed: true, dispatches: [] };
      };
      // Asked again with the same key: the first answer, wherever it was recorded, before the place is chosen anew.
      const before = await replay();
      if (before !== undefined) return before;
      // A Run in a channel itself records the consult beside its answer, in the thread of the message it answers.
      const topic = runsIn.id === runsIn.rootId ? await messageTurnAnswers(tx, actor.id, runId, runsIn.id) : undefined;
      const topicThread = topic === undefined ? undefined : await ensureThreadForMessage(tx, runsIn.id, topic);
      // The owner deleted the thread of the message the turn answers (conversations/threadDelete.ts): nothing goes there.
      if (topicThread !== undefined && isThreadDeleted(topicThread)) {
        const target = `#${runsIn.rootName ?? runsIn.rootId}`;
        throw new ConversationNotFoundError(target, threadDeletedText(`the message this turn answers in ${target}`));
      }
      const place = topicThread === undefined ? runsIn : await channelOf(tx, actor, topicThread.id);

      // Take the conversations' locks as a message written there would, then read the advisors and archive state under them.
      // The channel's is among them wherever the consult goes, so the same key asked at once is found here by the later one.
      await lockConversationsInOrder(tx, place.id === place.rootId ? [place.id] : [place.id, place.rootId]);
      const after = await replay();
      if (after !== undefined) return after;
      const [channel] = await tx
        .select({ advisors: conversations.advisors, archivedAt: conversations.archivedAt })
        .from(conversations)
        .where(eq(conversations.id, place.rootId));
      const [here] = await tx.select({ archivedAt: conversations.archivedAt }).from(conversations).where(eq(conversations.id, place.id));
      if (channel === undefined || here === undefined || channel.archivedAt !== null || here.archivedAt !== null) {
        throw new ConversationArchivedError(`#${place.rootName}`);
      }
      const [running] = await tx
        .select({ id: panels.id })
        .from(panels)
        .where(and(eq(panels.requestedBy, actor.id), eq(panels.conversationId, place.id), eq(panels.kind, "consult"), eq(panels.status, "running")));
      if (running !== undefined) throw consultRunning(running.id);
      const asked = chosenAdvisors(place.rootName, channel.advisors, body);
      const fresh = body.new === true;
      const slots: ConsultSlot[] = [];
      for (const advisor of asked) {
        // oxlint-disable-next-line no-await-in-loop -- One transaction's queries run one at a time; at most PANEL_LIMITS.maxAdvisors.
        slots.push(await selectConsultSlot(tx, env, { askerId: actor.id, conversationId: place.id, advisor, fresh, now }));
      }
      if (slots.every((slot) => !slot.available)) {
        throw new RunnerUnavailableError(
          `No machine can answer for ${asked.map((advisor, i) => `${advisor.name} (${slots[i]!.available ? "" : slots[i]!.reason})`).join("; ")}.`,
        );
      }

      const subject: ConsultSubjectDto = {
        kind: "question",
        channel: `#${place.rootName}`,
        question: body.question,
        ...(body.files === undefined || body.files.length === 0
          ? {}
          : { files: body.files.map((file) => ({ name: file.name, length: file.text.length })) }),
        advisors: asked,
        ...(fresh ? { fresh: true } : {}),
      };
      const panelId = randomUUID();
      await tx.insert(panels).values({
        id: panelId,
        kind: "consult",
        trigger: "manual",
        status: "running",
        conversationId: place.id,
        taskId: null,
        requestedBy: actor.id,
        idempotencyKey: body.idempotency_key ?? null,
        wakeDepth: run.wakeDepth,
        subjectKind: "question",
        subject,
        createdAt: now,
        deadlineAt: new Date(now.getTime() + PANEL_LIMITS.consultTimeoutMs + PANEL_LIMITS.serverDeadlineGraceMs),
      });

      const prompt = consultPrompt(actor.handle, `#${place.rootName}`, body);
      const dispatches: { runnerId: string; frame: PanelStartFrame }[] = [];
      for (const [ordinal, advisor] of asked.entries()) {
        const slot = slots[ordinal]!;
        const panelRunId = randomUUID();
        // oxlint-disable-next-line no-await-in-loop -- At most PANEL_LIMITS.maxAdvisors rows.
        await tx.insert(panelRuns).values({
          id: panelRunId,
          panelId,
          runnerId: slot.available ? slot.runnerId : null,
          ordinal,
          runtime: advisor.runtime,
          model: advisor.model,
          status: slot.available ? "running" : "unavailable",
          failureReason: slot.available ? null : slot.reason,
          startedAt: now,
          ...(slot.available ? {} : { endedAt: now }),
        });
        if (!slot.available) continue;
        dispatches.push({
          runnerId: slot.runnerId,
          frame: {
            type: "panel:start",
            panel_run_id: panelRunId,
            panel_id: panelId,
            kind: "consult",
            runtime: advisor.runtime,
            ...(advisor.model === null ? {} : { model: advisor.model }),
            ...(advisor.effort === null ? {} : { effort: advisor.effort }),
            system_prompt: CONSULT_SYSTEM_PROMPT,
            prompt,
            timeout_ms: PANEL_LIMITS.consultTimeoutMs,
            consult: {
              session_key: `${actor.id}:${place.id}:${advisor.id}`,
              continue_from: slot.continueFrom,
              ...(slot.newReason === undefined ? {} : { new_reason: slot.newReason }),
            },
          },
        });
      }
      return { panel: await loadPanelDto(tx, actor.id, panelId), replayed: false, dispatches };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw consultRunning(undefined);
    }
    throw error;
  }
}
