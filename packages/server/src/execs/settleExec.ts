/**
 * How a call of `pier exec` ends: once, with all its reports in one event where it was called from, which wakes the agent that
 * called as the end of a process it started does (background/backgroundWakes.ts). It ends when the last model has answered,
 * or when the time is up; whoever has not reported by then is on the card as not having.
 *
 * Its row names no Task, so that a Task's review (`uq_running_task_panel`) and calls from its workroom stand apart; which Task
 * it is of is told by the conversation. Everything locks in the order of the other panels: Task, panel, conversation.
 *
 * Called off, by the agent that called or as the Task closes, it wakes nobody from that moment on: a report that comes after
 * is kept on its row and changes no card.
 */

import { and, asc, eq, sql } from "drizzle-orm";

import { calledAs, EXEC_LIMITS, executorCalled, formatDuration, type ExecNamedDto, type ExecSubjectDto, type PanelConclusionDto, type PanelModelRunDto, type UsageCost } from "@pier/shared/protocol";

import { findConversation } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, messages, panelRuns, panels, runners, tasks, type ModelTokens } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PANEL_CONCLUSION_KEY } from "../panels/materials.ts";
import type { SettledPanelOutcome, StoppedPanelRun } from "../panels/settlePanel.ts";
import { SELF_WAKE, taskWakeDepthLimit } from "../runs/wake.ts";
import { costOf, countsOfRun, type UsageColumns } from "../usage/cost.ts";
import { depthOfReturn, lockUnlessArchived, placeToReturnTo } from "../wakes/wakes.ts";
import { madePictures } from "./madePictures.ts";

const OUT_OF_TIME = `It was not done after ${formatDuration(EXEC_LIMITS.runMs / 1_000)}, and its computer handed over no report.`;

/** What one row of a call says to people and to the agent, whatever became of it. */
export interface EndedExec extends Omit<UsageColumns, "inputNewTokens" | "outputTokens"> {
  readonly name: string | null;
  readonly runtime: string;
  readonly status: PanelModelRunDto["status"];
  readonly body: string | null;
  readonly failureReason: string | null;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  /** Null until its computer has said what it spent. */
  readonly inputNewTokens: number | null;
  readonly outputTokens: number | null;
  readonly usageByModel: readonly ModelTokens[] | null;
  readonly priceVersion: string | null;
}

const nameOf = (run: Pick<EndedExec, "name" | "runtime">, named: ExecNamedDto | undefined): string => executorCalled(run.name ?? run.runtime, named);
const tookOf = (run: EndedExec): string => (run.endedAt === null ? "" : `, ${formatDuration(Math.max(0, run.endedAt.getTime() - run.startedAt.getTime()) / 1_000)}`);
/** What it cost at list prices; undefined while its computer has not said what it spent. */
function costOfExec(run: EndedExec): UsageCost | undefined {
  const { inputNewTokens, outputTokens } = run;
  if (inputNewTokens === null) return undefined;
  return costOf({ counts: countsOfRun({ ...run, inputNewTokens, outputTokens: outputTokens ?? 0 }), byModel: run.usageByModel ?? [] }, run.priceVersion);
}

/** A partial cost is a lower bound: it is rounded down, and never said to be the most it can have been. */
function spentOf(run: EndedExec): string {
  const cost = costOfExec(run);
  if (cost === undefined || cost.usd === null) return ", cost not known";
  if (cost.status === "partial") return cost.usd < 0.01 ? ", cost not known in full (under $0.01 of it is)" : `, at least $${(Math.floor(cost.usd * 100) / 100).toFixed(2)}`;
  return cost.usd < 0.01 ? ", under $0.01" : `, about $${cost.usd.toFixed(2)}`;
}

const HOW: Partial<Record<EndedExec["status"], string>> = { aborted: "stopped", timed_out: "out of time", unavailable: "could not run" };

/** For a row of a call, the name of the guide's it was called by. */
export function calledIn(named: ExecNamedDto | undefined, model: string | null): { readonly called_as?: string } {
  const name = calledAs(model, named);
  return name === undefined ? {} : { called_as: name };
}

/** How it ended, in a few words: `reported`, `out of time, with a part`. */
function howOf(run: EndedExec): string {
  if (run.status === "completed") return "reported";
  return `${HOW[run.status] ?? "failed"}${run.body === null ? "" : ", with a part"}`;
}

/** `2 of 3 reported: a, b. Not checked by c (out of time).` */
export function execSummary(ended: readonly EndedExec[], named?: ExecNamedDto): string {
  const reported = ended.filter((run) => run.status === "completed");
  const others = ended.filter((run) => run.status !== "completed").map((run) => `${nameOf(run, named)} (${howOf(run)})`);
  const head = ended.length === 1 ? (reported.length === 1 ? `${nameOf(ended[0]!, named)} reported.` : "") : `${reported.length} of ${ended.length} reported${reported.length === 0 ? "" : `: ${reported.map((run) => nameOf(run, named)).join(", ")}`}.`;
  return [head, others.length === 0 ? "" : `Not checked by ${others.join(", ")}.`].filter((part) => part !== "").join(" ");
}

/** The card's text, as an agent reads it: what they looked at, what they were not given, then each report. */
export function renderExecCard(subject: ExecSubjectDto, ended: readonly EndedExec[], line: string | undefined): string {
  const { code } = subject;
  const looked =
    code === undefined
      ? "Code: none"
      : `Code: ${code.repo} at ${code.commit}${code.pr_number === undefined ? "" : ` (#${code.pr_number})`}${code.uncommitted === undefined || code.uncommitted === 0 ? "" : `; ${code.uncommitted} changed ${code.uncommitted === 1 ? "file was" : "files were"} not committed, and not seen`}`;
  return [
    `TL;DR: ${execSummary(ended, subject.named)}`,
    [
      ...(line === undefined ? [] : [`- Asked in ${line}${subject.follows === undefined ? "" : `, following ${subject.follows}`}`]),
      `- ${looked}`,
      ...subject.not_given.map(({ ref, reason, names }) => `- Not given${names === undefined ? "" : ` to ${names.join(", ")}`}: ${ref}, as ${reason}`),
    ].join("\n"),
    ...ended.map((run) =>
      [
        `## ${nameOf(run, subject.named)}: ${howOf(run)}${tookOf(run)}${spentOf(run)}`,
        ...(run.status === "completed" ? [] : [`Not checked: ${run.failureReason ?? "it did not say why."}`]),
        ...(run.body === null ? [] : [run.body]),
      ].join("\n\n"),
    ),
  ].join("\n\n");
}

/**
 * Ends a call when nothing of it is at work any more, or, with `forceTimeout`, when its time is up. Undefined when it is not
 * its time yet, or it had ended.
 */
export async function trySettleExec(
  db: DbPool,
  panelId: string,
  options: { readonly forceTimeout?: boolean | undefined; readonly wakeDepthLimit: number; readonly now: Date },
): Promise<SettledPanelOutcome | undefined> {
  const [meta] = await db.select({ conversationId: panels.conversationId }).from(panels).where(eq(panels.id, panelId));
  if (meta === undefined) return undefined;
  return db.transaction(async (tx) => {
    // As every change to a Task locks: closing it comes before this, or after.
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.workroomConversationId, meta.conversationId)).for("share");
    const [panel] = await tx.select().from(panels).where(eq(panels.id, panelId)).for("update");
    if (panel === undefined || panel.status !== "running" || panel.subject.kind !== "exec") return undefined;
    if (options.forceTimeout === true && panel.deadlineAt > options.now) return undefined;

    const atWork = and(eq(panelRuns.panelId, panel.id), eq(panelRuns.status, "running"));
    const stoppedRuns: StoppedPanelRun[] = [];
    if (options.forceTimeout === true) {
      const late = await tx
        .update(panelRuns)
        // One that was stopped and never answered was stopped, not slow.
        .set({ status: sql`CASE WHEN ${panelRuns.failureReason} IS NULL THEN 'timed_out' ELSE 'aborted' END`, failureReason: sql`coalesce(${panelRuns.failureReason}, ${OUT_OF_TIME})`, endedAt: options.now, activitySummary: null })
        .where(atWork)
        .returning({ id: panelRuns.id, runnerId: panelRuns.runnerId });
      for (const { id, runnerId } of late) {
        // Pictures that came before the report that did not.
        // oxlint-disable-next-line no-await-in-loop -- at most three.
        const pictures = await madePictures(tx, id);
        // oxlint-disable-next-line no-await-in-loop
        if (pictures !== "") await tx.update(panelRuns).set({ body: pictures }).where(eq(panelRuns.id, id));
        if (runnerId !== null) stoppedRuns.push({ runnerId, panelRunId: id });
      }
    } else if ((await tx.select({ id: panelRuns.id }).from(panelRuns).where(atWork).limit(1)).length > 0) {
      return undefined;
    }

    const outcome = { panelId: panel.id, conversationId: panel.conversationId, taskId: null, traced: false, stoppedRuns };
    const callOff = async (): Promise<SettledPanelOutcome> => {
      await tx.update(panels).set({ status: "canceled", settledAt: options.now }).where(eq(panels.id, panel.id));
      return { ...outcome, status: "canceled", wakes: false, inboxActorIds: [] };
    };
    const [caller] = await tx.select({ archivedAt: actors.archivedAt }).from(actors).where(eq(actors.id, panel.requestedBy));
    const place = await placeToReturnTo(tx, panel.requestedBy, panel.conversationId);
    if (caller === undefined || caller.archivedAt !== null || place === undefined || place.closedTask || !(await lockUnlessArchived(tx, place.lockIds))) return callOff();

    const rows = await tx
      .select({ run: panelRuns, runnerName: runners.name })
      .from(panelRuns)
      .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
      .where(eq(panelRuns.panelId, panel.id))
      .orderBy(asc(panelRuns.ordinal));
    const ended = rows.map(({ run }) => run);
    const { line, setSeq } = await lineOf(tx, panel);
    const status = ended.some((run) => run.status === "completed") ? "completed" : "failed";
    const { named } = panel.subject;
    const conclusion: PanelConclusionDto = {
      panel_id: panel.id,
      kind: "exec",
      trigger: panel.trigger,
      status,
      subject: panel.subject,
      summary: execSummary(ended, named),
      models: rows.map(({ run, runnerName }) => ({
        id: run.id,
        runtime: run.runtime,
        model: run.model,
        ...(run.name === null ? {} : { name: run.name }),
        ...calledIn(named, run.name),
        runner_name: runnerName,
        status: run.status,
        ...(run.body === null ? {} : { body: run.body }),
        ...(run.status === "completed" ? {} : { reason: run.failureReason }),
        started_at: run.startedAt.toISOString(),
        ended_at: run.endedAt?.toISOString() ?? null,
        cost: costOfExec(run),
      })),
      advisory_only: true,
    };
    const wakeDepth = await depthOfReturn(tx, { conversationId: panel.conversationId, setSeq, wakeDepth: panel.wakeDepth });
    // An own wake is not weighed by its hops where it is handed over, so whether it is one is decided here.
    const wakes = wakeDepth < taskWakeDepthLimit(options.wakeDepthLimit);
    const card = await appendMessage(tx, {
      conversationId: panel.conversationId,
      senderId: panel.requestedBy,
      kind: "event",
      content: renderExecCard(panel.subject, ended, line),
      metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion, ...(wakes ? SELF_WAKE : {}) },
      wakeDepth,
      countsUnread: false,
      breaksFreshness: false,
    });
    await tx.update(panels).set({ status, settledAt: options.now, settledMessageId: card.id, wakeDepth }).where(eq(panels.id, panel.id));
    return { ...outcome, status, wakes, inboxActorIds: [panel.requestedBy] };
  });
}

/** The line a call left where it was made, as its agent names it. What is said there after it came after the call. */
async function lineOf(tx: DbTx, panel: { readonly sourceMessageId: string | null; readonly conversationId: string; readonly requestedBy: string }): Promise<{ readonly line: string | undefined; readonly setSeq: number }> {
  const [row] = panel.sourceMessageId === null ? [] : await tx.select({ seq: messages.convSeq }).from(messages).where(eq(messages.id, panel.sourceMessageId));
  const conversation = await findConversation(tx, panel.requestedBy, { type: "id", id: panel.conversationId });
  return { line: row === undefined || conversation === undefined ? undefined : `${conversation.target}:${row.seq}`, setSeq: row?.seq ?? 0 };
}
