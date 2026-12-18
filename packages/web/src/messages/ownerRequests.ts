/**
 * Requests to the owner in messages (shared protocol/requests.ts, T-1027): how each stands as the page holds it. The
 * server says how one stood when it was read; a decision or a newer request of the same asker that arrives later in
 * the same conversation changes that at once, without reading it again.
 */

import type { ActorRole, ActorKind, InboxGroupSummary, InboxRequest, InboxResponse, MessageDto, MessageRequestDto } from "@pier/shared/protocol";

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

/** Requests that wait for the reader and are not put off, oldest first. */
export const requestsWaitingNow = (requests: readonly InboxRequest[] | undefined): readonly InboxRequest[] =>
  (requests ?? []).filter((request) => request.later_until === undefined);

/** The value lines of a request, as plain text for a card: `runtime: codex`, without the list's marks. */
export const requestValueLines = (message: Pick<MessageDto, "content">): readonly string[] =>
  message.content
    .split("\n")
    .slice(1)
    .filter((line) => line.trim() !== "")
    .map((line) => line.replace(/^- /, "").replaceAll("`", ""));

/** The Board's summary with the requests in messages that wait on the reader, for the badge beside Board. */
export function boardWithRequests(inbox: InboxResponse | undefined): InboxGroupSummary | undefined {
  const board = inbox?.board;
  const waiting = requestsWaitingNow(inbox?.requests).length;
  if (board === undefined || waiting === 0) return board;
  const needs = board.needs_me + waiting;
  return { ...board, needs_me: Math.min(needs, BADGE_CAP), needs_me_capped: board.needs_me_capped || needs > BADGE_CAP };
}

/** The most a summary counts (the server's `UNREAD_DISPLAY_CAP`). */
const BADGE_CAP = 99;
