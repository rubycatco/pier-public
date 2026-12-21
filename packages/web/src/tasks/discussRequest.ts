/**
 * Talking a waiting request over without answering it (T-1243): in the Task, as a comment, or in a channel, as a new
 * message the reader writes. Neither answers, decides or withdraws what is asked.
 */

import type { ConversationDto, TaskDto } from "@pier/shared/protocol";

import { splitWaitingPrompt } from "./waitingPrompt.ts";

/** Where a request can be taken to talk it over: the Task's Home, when it is a channel or direct conversation still open. */
export interface DiscussPlace {
  /** `#name` or `@handle`, as the page addresses it. */
  readonly target: string;
  /** Where the conversation's unsent draft is kept: a channel's id, a direct conversation's `@handle` (as `Conversation` keys them). */
  readonly draftKey: string;
  readonly conversation: Pick<ConversationDto, "kind" | "target">;
}

export function discussPlace(task: Pick<TaskDto, "home">): DiscussPlace | undefined {
  const home = task.home;
  if (home === null || (home.archived_at ?? null) !== null || home.between !== undefined) return undefined;
  if ((home.kind === "channel" || home.kind === "private") && home.target.startsWith("#")) {
    return { target: home.target, draftKey: home.id, conversation: home };
  }
  if (home.kind === "dm" && home.target.startsWith("@")) return { target: home.target, draftKey: home.target, conversation: home };
  return undefined;
}

/** Messages read at once while looking for the asking event, and how many such pages at most (`readMessagesQuerySchema`). */
export const ASKING_PAGE = 200;
const ASKING_PAGES = 5;

/**
 * The number of the event that asked (`waiting_event_id`) in the workroom, read newest first a page at a time: a long talk
 * since the request pushes it out of the latest page. Undefined once the workroom's start is reached, or after
 * `ASKING_PAGES` pages, so a click never reads a whole long workroom.
 */
export async function askingSeq(
  eventId: string,
  read: (before: number | undefined) => Promise<readonly { readonly id: string; readonly conv_seq: number }[]>,
): Promise<number | undefined> {
  let before: number | undefined;
  for (let page = 0; page < ASKING_PAGES; page += 1) {
    const messages = await read(before);
    const found = messages.find((message) => message.id === eventId);
    if (found !== undefined) return found.conv_seq;
    const oldest = messages[0]?.conv_seq;
    if (oldest === undefined || oldest <= 1 || (before !== undefined && oldest >= before)) return undefined;
    before = oldest;
  }
  return undefined;
}

/** The asking event's address in the workroom (`T-n:seq`) once its number is known, else the Task itself. */
export const requestCitation = (taskRef: string, seq: number | undefined): string => (seq === undefined ? taskRef : `${taskRef}:${seq}`);

/**
 * What the channel's message box opens with: the request's address on a line of its own, its opening quoted, and the
 * asker named, so that whoever reads the channel can find what is asked and the agent hears of the talk (T-1243).
 */
export function discussionDraft(task: Pick<TaskDto, "ref" | "waiting_note" | "waiting_by">, seq: number | undefined): string {
  const lines = [requestCitation(task.ref, seq)];
  // Its first sentence, as the waiting card's headline cuts it: the citation leads to the rest.
  const headline = splitWaitingPrompt(task.waiting_note).headline?.trim();
  if (headline) lines.push(...headline.split(/\r?\n/).map((line) => (line.trim() === "" ? ">" : `> ${line}`)));
  return `${lines.join("\n")}\n\n${task.waiting_by ? `@${task.waiting_by} ` : ""}`;
}

/** A draft already begun there is kept: the quote goes after it, unless the draft already cites the request. */
export function withDiscussion(existing: string, draft: string): string {
  const before = existing.trimEnd();
  if (before === "") return draft;
  const citation = draft.split("\n", 1)[0]!;
  return before.split(/\r?\n/).some((line) => line.trim() === citation) ? existing : `${before}\n\n${draft}`;
}

/** Until this exact asking event is located, even the last message may belong to an earlier request. */
export function discussionAfter<T extends { readonly kind: string; readonly conv_seq: number }>(
  messages: readonly T[], seq: number | undefined,
): T[] {
  if (seq === undefined) return [];
  return messages.filter((message) => message.conv_seq > seq && message.kind === "chat");
}
