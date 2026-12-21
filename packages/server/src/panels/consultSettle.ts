/**
 * Settling a consult (T-1386, `consult.ts`): once every advisor asked has answered, failed or run out of time, one
 * event in the asking agent's conversation says who asked which advisors, how each session went and what each answer
 * spent. It counts as no unread and wakes nobody; the answers themselves are in its `panel` metadata, for the web page
 * to show on request, and never in its text, so an agent reading the conversation later does not read them again.
 */

import { asc, eq } from "drizzle-orm";

import { consultRunLine, type ConsultSubjectDto, type PanelConclusionDto, type PanelModelRunDto } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, panelRuns, panels, runners } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { consultRunFields } from "./consultFields.ts";
import { PANEL_CONCLUSION_KEY } from "./materials.ts";
import type { SettledPanelOutcome, StoppedPanelRun } from "./settlePanel.ts";

const QUESTION_EXCERPT = 120;

/** The question's first line, cut short. */
export function questionExcerpt(question: string): string {
  const line = question.trim().split("\n")[0]!.trim();
  return line.length <= QUESTION_EXCERPT ? line : `${line.slice(0, QUESTION_EXCERPT - 1)}…`;
}

export function renderConsultMarkdown(asker: string, subject: ConsultSubjectDto, models: readonly PanelModelRunDto[]): string {
  const files = subject.files === undefined ? "" : ` with ${subject.files.length === 1 ? "1 file" : `${subject.files.length} files`}`;
  const head = `${asker} consulted ${models.map((run) => run.advisor ?? run.runtime).join(", ")}${files}: "${questionExcerpt(subject.question)}"`;
  return [head, ...models.map((run) => `- ${consultRunLine(run)}`)].join("\n");
}

/** Writes the consult's event and settles it. Caller holds the panel's row lock and the conversations' locks. */
export async function settleConsultInTx(
  tx: DbTx,
  panel: { readonly id: string; readonly conversationId: string; readonly requestedBy: string; readonly trigger: "manual" | "pr"; readonly wakeDepth: number; readonly subject: ConsultSubjectDto },
  ownerId: string,
  now: Date,
  stoppedRuns: readonly StoppedPanelRun[],
): Promise<SettledPanelOutcome> {
  const rows = await tx
    .select({
      id: panelRuns.id,
      ordinal: panelRuns.ordinal,
      runtime: panelRuns.runtime,
      model: panelRuns.model,
      runnerName: runners.name,
      status: panelRuns.status,
      body: panelRuns.body,
      failureReason: panelRuns.failureReason,
      startedAt: panelRuns.startedAt,
      endedAt: panelRuns.endedAt,
      session: panelRuns.session,
      inputTokens: panelRuns.inputTokens,
      inputNewTokens: panelRuns.inputNewTokens,
      cacheReadTokens: panelRuns.cacheReadTokens,
      cacheWriteTokens: panelRuns.cacheWriteTokens,
      outputTokens: panelRuns.outputTokens,
    })
    .from(panelRuns)
    .leftJoin(runners, eq(runners.id, panelRuns.runnerId))
    .where(eq(panelRuns.panelId, panel.id))
    .orderBy(asc(panelRuns.ordinal));
  const models: PanelModelRunDto[] = rows.map((row) => ({
    id: row.id,
    runtime: row.runtime,
    model: row.model,
    runner_name: row.runnerName ?? null,
    status: row.status,
    ...(row.status === "completed" ? { body: row.body } : { reason: row.failureReason }),
    started_at: row.startedAt.toISOString(),
    ended_at: row.endedAt?.toISOString() ?? null,
    ...consultRunFields(panel.subject, row),
  }));
  const status = models.some((run) => run.status === "completed") ? "completed" : "failed";
  const [asker] = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.id, panel.requestedBy));
  const markdown = renderConsultMarkdown(asker?.handle ?? "An agent", panel.subject, models);
  const conclusion: PanelConclusionDto = {
    panel_id: panel.id,
    kind: "consult",
    trigger: panel.trigger,
    status,
    subject: panel.subject,
    summary: markdown.split("\n")[0]!,
    models,
  };
  const message = await appendMessage(tx, {
    conversationId: panel.conversationId,
    senderId: ownerId,
    kind: "event",
    content: markdown,
    metadata: { ...BY_SERVER, [PANEL_CONCLUSION_KEY]: conclusion },
    wakeDepth: panel.wakeDepth,
    countsUnread: false,
    breaksFreshness: false,
  });
  await tx.update(panels).set({ status, settledAt: now, settledMessageId: message.id }).where(eq(panels.id, panel.id));
  return {
    panelId: panel.id,
    conversationId: panel.conversationId,
    taskId: null,
    status,
    wakes: false,
    traced: false,
    inboxActorIds: [],
    stoppedRuns,
  };
}
