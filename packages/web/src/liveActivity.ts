/** Combine the current work with the paginated history without reading any conversation. */
import type { InboxEntry, InboxRequest, InboxResponse, QueuedWakeDto } from "@pier/shared/protocol";

import {
  activeRunsByConversationId,
  activityWithRequests,
  describeActivityRow,
  flattenActivityPages,
  putOff,
  type ActivityChip,
  type ActivityKindFilter,
  type ActivityRowView,
} from "./activityFeed.ts";
import { describeRequest } from "./activityRequests.ts";
import { approvalTargets, taskLaterTarget, type LaterTarget } from "./later.ts";
import { requestHeadline } from "./messages/ownerRequests.ts";
import { withMessage } from "./routeHash.ts";
import { hashForTarget } from "./routes.ts";
import { wakeWaitLabel, type WaitsFor } from "./runs/activity.ts";
import { formatHourMinute } from "./time.ts";
import { asksOf } from "./tasks/asks.ts";
import { everyoneAsked } from "./tasks/ball.ts";
import { arrangeBoard, type BoardSources, type TaskCard } from "./tasks/board.ts";
import { commandLabel, prLabel, returnLabel, waitAge } from "./tasks/liveLabels.ts";

type Work = Omit<BoardSources, "closed" | "me"> & {
  readonly me: string;
  /** Requests in messages that wait for the reader's decision (`InboxResponse.requests`); none on older servers. */
  readonly requests?: readonly InboxRequest[] | undefined;
};

interface ActivitySources {
  readonly pages: readonly InboxResponse[];
  readonly work: Work;
  readonly unreadDocs?: readonly InboxEntry[] | undefined;
  readonly openTaskRef?: string | undefined;
  /** The conversation open beside the list (a Task's reference, a thread's target): its row stays while it is open. */
  readonly selected?: string | undefined;
  readonly now: number;
  readonly zone: string;
}

const queuedChip = (wake: WaitsFor & Pick<QueuedWakeDto, "agent_handle">): ActivityChip => ({
  label: `@${wake.agent_handle} · ${wakeWaitLabel(wake)}`,
  tone: "active",
});

function taskChips(card: TaskCard, row: ActivityRowView, now: number, zone: string): ActivityChip[] {
  const { task, queued, heldUpBy, scheduledWakes, awaitedCommands } = card;
  // A Task's status shows as a chip now that no group names it; in progress goes without saying.
  const chips = task.status === "in_progress" ? [] : [...row.chips];
  const age = waitAge(task, now);
  if (chips[0] && card.asksMe.length === 0 && asksOf(task).length > 1) chips[0] = { ...chips[0], label: `Waiting on ${everyoneAsked(card)}` };
  if (age && chips[0]) chips[0] = { ...chips[0], label: `${chips[0].label} · ${age}` };
  if (heldUpBy.length) chips.push({ label: `Needs ${heldUpBy.join(", ")} first`, tone: "active" });
  if (queued) chips.push(queuedChip(queued));
  if (awaitedCommands.length) chips.push({ label: `Waiting for ${commandLabel(awaitedCommands)}`, tone: "active" });
  const wake = scheduledWakes[0];
  if (wake) {
    const who = wake.agent_handle !== task.assignee ? `@${wake.agent_handle} · ` : "";
    chips.push({ label: who + returnLabel(wake, now, zone), tone: "active", title: wake.reason });
  }
  const prs = prLabel(task.watched_prs, now);
  if (prs) chips.push({ ...prs, tone: "active" });
  if (card.ball.state === "nobody") chips.push({ label: "Nobody on it", tone: "amber" });
  if (!card.working && task.assignee && task.assignee !== queued?.agent_handle) {
    chips.push({ label: `@${task.assignee}`, tone: "neutral" });
  }
  return chips;
}

export function buildActivityRows({ pages, work, unreadDocs, openTaskRef, selected, now, zone }: ActivitySources): ActivityRowView[] {
  const history = activityWithRequests(flattenActivityPages(pages), work.open, work.me, work.inbox, unreadDocs);
  // A Task in the Task list stands as the Board shows it, even when a history page is older or newer (T-416):
  // the history adds only its preview, read state and time. A Task outside the list keeps what the history says.
  const open = new Map(work.open.map((task) => [task.workroom_conversation_id, task]));
  const entries = new Map(history.map((entry) => {
    const task = entry.conversation.kind === "task" ? open.get(entry.conversation.id) : undefined;
    return [entry.conversation.id, task ? { ...entry, task } : entry];
  }));
  const working = new Map(activeRunsByConversationId(work.runs ?? []));
  const queued = new Map<string, QueuedWakeDto>();
  const rows = new Map<string, ActivityRowView>();
  const describe = (entry: InboxEntry) => describeActivityRow(entry, {
    myHandle: work.me, workingByConversationId: working, openTaskRef, timeZone: zone,
  });

  // The Board's cards lend a Task its live chips. Only a request is listed whatever its read state; any other
  // Task comes in through the history, or by being unread when it is older than the loaded pages (T-547). One
  // still open beside the list stays, so answering an old request does not pull its row out from under the reader.
  for (const { id: group, cards, later = [] } of arrangeBoard({ ...work, closed: [] })) {
    if (group === "closed") continue;
    for (const card of [...cards, ...later]) {
      const { task } = card;
      const id = task.workroom_conversation_id;
      const loaded = entries.get(id);
      const beside = task.ref.toUpperCase() === selected?.toUpperCase();
      if (group !== "requests" && !loaded && !card.inbox?.unread && !beside) continue;
      if (card.working && !working.has(id) && task.active_run) working.set(id, `@${task.active_run.agent_handle} is working`);
      const entry: InboxEntry = loaded ?? {
        conversation: { id, kind: "task", name: null, target: task.ref },
        task, home: task.home?.target, private: task.home?.kind === "private",
        last_activity_at: task.updated_at, last_chat_at: null,
        unread: card.inbox?.unread ?? 0, unread_capped: card.inbox?.unread_capped ?? false, mentioned: card.inbox?.mentioned ?? false,
        needs_me: card.inbox?.needs_me, needs_me_message: card.inbox?.needs_me_message,
      };
      const [asked, ...more] = group === "requests" ? card.asksMe.map((ask) => describeRequest(ask, work.me, now)) : [];
      // A question outranks a mention in the same Task: the row is the question's, and opens the Task (T-585).
      const row = describe(asked === undefined ? entry : { ...entry, needs_me_message: undefined });
      // A Task not waiting on the reader still waits on them while a mention of them in it is unread.
      const waiting = group === "requests" || row.group === "requests" || row.group === "later";
      const laterTarget = taskLaterTarget(card.asksMe, id, entry.needs_me_message?.seq);
      const shown = { ...row, request: asked, chips: taskChips(card, row, now, zone) };
      // Put off by the reader, as the Task says (T-687); a mention alone is put off as its row says.
      const until = card.later ?? (group === "requests" ? undefined : row.later);
      const waits = (each: typeof shown): ActivityRowView => until !== undefined
        ? putOff({ ...each, needsMyAction: true }, until, laterTarget)
        : { ...each, group: "requests", needsMyAction: true, highlighted: true, later: undefined, laterTarget };
      rows.set(id, waiting ? waits(shown) : { ...shown, group: undefined });
      // Each thing a Task asks the reader has a row; what is unread there is said once, on the first.
      for (const request of more) {
        const own = `${id}:${request.task.waiting_event_id}`;
        rows.set(own, waits({ ...shown, id: own, request, unread: undefined }));
      }
    }
  }

  // A queued wake marks the row it belongs to. A Run or wake alone adds no row: Activity lists what is new.
  for (const wake of work.queued ?? []) {
    const id = wake.conversation?.id;
    if (id !== undefined && !working.has(id) && !queued.has(id)) queued.set(id, wake);
  }
  for (const [id, entry] of entries) {
    if (rows.has(id)) continue;
    const row = describe(entry);
    const wake = queued.get(id);
    rows.set(id, wake ? { ...row, chips: [...row.chips, queuedChip(wake)] } : row);
  }
  // A request in a message waits on the reader, read or not, until decided: a row of its own beside whatever else is
  // new where it was asked, as the badge counts it (T-1186), opening at the request.
  const approvals = approvalTargets(work.requests ?? []);
  for (const request of work.requests ?? []) {
    const row = messageRequestRow(request, zone, approvals.get(request.message.conversation_id)!);
    rows.set(row.id, row);
  }
  // Later covers a conversation. Include the newest request or mention listed here for it, while
  // still letting the server refuse anything newer that this list has not shown.
  const newest = new Map<string, number>();
  for (const { laterTarget: target } of rows.values()) {
    if (target?.seq !== undefined) newest.set(target.conversationId, Math.max(target.seq, newest.get(target.conversationId) ?? 0));
  }
  return [...rows.values()].map(row => {
    const target = row.laterTarget;
    const seq = target && newest.get(target.conversationId);
    return {
      ...row,
      ...(target && seq !== undefined && target.seq !== seq ? { laterTarget: { ...target, seq } } : {}),
      ...(row.needing && { needing: { ...row.needing, age: waitAge({ waiting_since: row.needing.at }, now) } }),
    };
  });
}

function messageRequestRow({ message, target, later_until }: InboxRequest, zone: string, laterTarget: LaterTarget): ActivityRowView {
  const direct = !target.startsWith("#");
  const needing = {
    sender: `@${message.sender_handle}`, senderHandle: message.sender_handle, text: requestHeadline(message),
    seq: message.conv_seq, at: message.created_at, direct, approval: true,
  } as const;
  const row: ActivityRowView = {
    id: `request:${message.id}`,
    kind: direct ? "chat" : "thread",
    group: "requests",
    target,
    href: withMessage(hashForTarget(target), message.conv_seq),
    title: target,
    fullTitle: target,
    isPrivate: false,
    chips: [],
    needing,
    preview: `${needing.sender}: ${needing.text}`,
    previewSender: `${needing.sender}:`,
    previewBody: needing.text,
    timestamp: message.created_at,
    timeLabel: formatHourMinute(message.created_at, zone),
    laterTarget,
    waitsOnMe: false,
    needsMyAction: true,
    highlighted: true,
    selected: false,
  };
  return later_until === undefined ? row : putOff(row, later_until, laterTarget);
}

/** How many wait on the reader within the selected type. */
export function countRequests(rows: readonly ActivityRowView[], kind: ActivityKindFilter): number {
  return rows.filter((row) => row.group === "requests" && (kind === "all" || row.kind === kind)).length;
}

/**
 * The default inbox lists the 200 newest conversations, then pinned ones and every other that needs the reader, at most
 * 100 more (T-1186): an older channel mention or direct message has no other way into Activity. Never claim a global
 * zero on a list that may have stopped short of one.
 */
export function canConfirmNoRequests(inbox: InboxResponse): boolean {
  const needing = inbox.entries.filter((entry) => entry.needs_me === true).length;
  return needing < 100 && !inbox.board?.needs_me && !inbox.docs?.needs_me && (inbox.requests?.length ?? 0) < 100;
}
