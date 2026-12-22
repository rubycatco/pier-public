/** Panels in a channel being archived, or a thread being deleted, end with it: their runs are stopped and no card is written (T-1229, T-1493). */

import { and, asc, eq, inArray, or, type SQL } from "drizzle-orm";

import type { DbTx } from "../db/client.ts";
import { conversations, panelRuns, panels } from "../db/schema.ts";
import type { StoppedPanelRun } from "./settlePanel.ts";

/**
 * Cancels running panels (consults, and once `pier discuss`) in a channel or its threads during channel archive,
 * before `lockConversationsInOrder`, preserving `panels FOR UPDATE -> conversations` lock order.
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
  return cancelRunningPanels(tx, inArray(panels.conversationId, inChannelOrThreads), now, "The channel was archived before the panel finished.", options);
}

/** Cancels the consults running in a thread the owner deletes (conversations/threadDelete.ts), in the same lock order. */
export function cancelRunningPanelsOfThread(tx: DbTx, threadId: string, now: Date): Promise<StoppedPanelRun[]> {
  return cancelRunningPanels(tx, eq(panels.conversationId, threadId), now, "The thread was deleted before the panel finished.", {});
}

async function cancelRunningPanels(
  tx: DbTx,
  where: SQL,
  now: Date,
  reason: string,
  options: { readonly skipLocked?: boolean },
): Promise<StoppedPanelRun[]> {
  const running = await tx
    .select({ id: panels.id })
    .from(panels)
    .where(and(where, eq(panels.status, "running")))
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
      failureReason: reason,
      endedAt: now,
      activitySummary: null,
    })
    .where(and(inArray(panelRuns.panelId, panelIds), eq(panelRuns.status, "running")))
    .returning({ id: panelRuns.id, runnerId: panelRuns.runnerId });

  return aborted.flatMap((r) => (r.runnerId === null ? [] : [{ runnerId: r.runnerId, panelRunId: r.id }]));
}
