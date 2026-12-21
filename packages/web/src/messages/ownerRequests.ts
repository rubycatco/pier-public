/**
 * Requests to the owner in messages (shared protocol/requests.ts, T-1027): how each stands as the page holds it. The
 * server says how one stood when it was read; a decision or a newer request of the same asker that arrives later in
 * the same conversation changes that at once, without reading it again.
 */

import type { ActorRole, ActorKind, InboxRequest, MessageDto, MessageRequestDto, TaskDto } from "@pier/shared/protocol";

/** Each request among `messages` (ascending by `conv_seq`, one conversation), by id, as it stands now. */
export function liveRequests(messages: readonly MessageDto[]): ReadonlyMap<string, MessageRequestDto> {
  const standing = new Map<string, MessageRequestDto>();
  const openOf = new Map<string, string>();
  for (const message of messages) {
    if (message.request !== undefined) {
      // A newer request of the same asker takes the place of one that still waited.
      const earlier = openOf.get(message.sender_id);
      const was = earlier === undefined ? undefined : standing.get(earlier);
      if (earlier !== undefined && was?.state === "open") standing.set(earlier, { ...was, state: "superseded" });
      standing.set(message.id, message.request);
      if (message.request.state === "open") openOf.set(message.sender_id, message.id);
      continue;
    }
    const decided = message.request_decision;
    const was = decided === undefined ? undefined : standing.get(decided.request_id);
    if (decided === undefined || was === undefined || (was.state !== "open" && was.state !== "superseded")) continue;
    standing.set(decided.request_id, {
      kind: was.kind,
      options: was.options,
      state: decided.decision,
      ...(decided.decision === "approved" ? { done: decided.done === true } : {}),
      decided_by: message.sender_handle,
      decision_seq: message.conv_seq,
    });
  }
  return standing;
}

/** Only the owner decides, and only what still waits. */
export const mayDecideRequest = (request: MessageRequestDto, me: { readonly kind: ActorKind; readonly role: ActorRole }): boolean =>
  request.state === "open" && me.kind === "human" && me.role === "owner";

/** One line on how a request stands, for under it. */
export function requestStandingText(request: MessageRequestDto): string {
  switch (request.state) {
    case "open":
      return "Waits for the owner's decision";
    case "superseded":
      return "Asked again below: this one can no longer be approved";
    case "declined":
      return `Declined by @${request.decided_by ?? "the owner"}`;
    case "approved":
      return request.done === false
        ? `Approved by @${request.decided_by ?? "the owner"}, but not done: the decision below says why`
        : `Approved by @${request.decided_by ?? "the owner"} and done`;
  }
}

/** The request's first line, as a card names it: `Create agent @keel`. */
export const requestHeadline = (message: Pick<MessageDto, "content">): string => (message.content.split("\n", 1)[0] ?? "").replace(/:$/, "");

/** What the Board can open now, from the waiting-for-me list and requests in messages (T-1372).
 * Activity's Task count also includes unread mentions, even in the folded Backlog.
 */
export function decisionsWaitingNow<T extends Pick<TaskDto, "status" | "waiting_later_until">>(
  waitingOnMe: readonly T[] | undefined,
  requests: readonly InboxRequest[] | undefined,
) {
  const tasks = (waitingOnMe ?? []).filter((task) => task.status === "waiting" && task.waiting_later_until == null);
  const messages = (requests ?? []).filter((request) => request.later_until === undefined);
  return { tasks, messages, count: tasks.length + messages.length };
}

/** The value lines of a request, as plain text for a card: `runtime: codex`, without the list's marks. */
export const requestValueLines = (message: Pick<MessageDto, "content">): readonly string[] =>
  message.content
    .split("\n")
    .slice(1)
    .filter((line) => line.trim() !== "")
    .map((line) => line.replace(/^- /, "").replaceAll("`", ""));
