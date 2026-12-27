/**
 * What a Doc's page says of those at work on it (T-2149): how far the reader's comments have got, who is editing the Doc,
 * and what others changed since the reader opened it. A comment is a message in the Doc's conversation, which has the
 * receipts and the Docs changed for it, and each version leaves an event there. Only shown: it wakes and marks nothing.
 */

import type { DocDto, MessageDto, ReceiptDto, RunDto } from "@pier/shared/protocol";

import { DOC_EDIT_EVENT } from "../messages/activity.ts";
import { ownMessageReceipts } from "../messages/receipts.ts";
import type { Thread } from "./docPage.ts";

/** How many places of the text differ between two versions. */
export const changesLabel = (changes: number): string => (changes === 0 ? "No changes to the text" : changes === 1 ? "1 change" : `${changes} changes`);

/** The version of the Doc `ref` whose writing left this event, if it is one: its sender wrote that version. */
export function docVersionOf(message: Pick<MessageDto, "kind" | "content">, ref: string): number | undefined {
  const [, doc, version] = (message.kind === "event" && DOC_EDIT_EVENT.exec(message.content)) || [];
  return doc === ref ? Number(version) : undefined;
}

/** By a comment's number, the message that published it, among those held. */
export function commentMessages(messages: readonly MessageDto[]): ReadonlyMap<number, MessageDto> {
  return new Map(messages.flatMap((message) => (message.doc_review?.comments ?? []).map((number): [number, MessageDto] => [number, message])));
}

/** How many comments the message published: what it says of its receipts and changes holds for all of them together. */
export const sentTogether = (message: Pick<MessageDto, "doc_review">): number => message.doc_review?.comments?.length ?? 0;

export interface CommentProgress {
  /** The comment it stands beside. */
  readonly number: number;
  readonly message: MessageDto;
  /** Whom the comment was for, with how far each has got; none recorded for one from before this was kept. */
  readonly receipts: readonly ReceiptDto[];
  /** Handles of those who wrote in the thread after it: of them only one still at work on it is shown. */
  readonly answered: ReadonlySet<string>;
}

/**
 * The reader's latest comment in an open thread. Which came first is told by the messages, since a draft may be written
 * long before it is published.
 */
export function commentProgress({ root, replies }: Thread, messages: ReadonlyMap<number, MessageDto>, myId: string): CommentProgress | undefined {
  if (root.state !== "published" || root.resolved !== null) return undefined;
  const said = [root, ...replies]
    .flatMap(({ number }) => {
      const message = messages.get(number);
      return message === undefined ? [] : [{ number, message }];
    })
    .toSorted((one, other) => one.message.conv_seq - other.message.conv_seq || one.number - other.number);
  const mine = said.findLast(({ message }) => message.sender_id === myId);
  if (mine === undefined) return undefined;
  const after = said.filter(({ message }) => message.conv_seq > mine.message.conv_seq);
  return {
    ...mine,
    receipts: ownMessageReceipts(mine.message, myId) ?? [],
    answered: new Set(after.map(({ message }) => message.sender_handle)),
  };
}

/**
 * Whether a comment of the threads on screen was published by a message from before those held. A message is no older than
 * its comments, so once messages from before the comment are held and it is not among them, it is not to be found.
 */
export function needsEarlierMessages(
  shown: readonly Thread[],
  held: { readonly messages: readonly MessageDto[]; readonly hasEarlier: boolean },
  found: ReadonlyMap<number, MessageDto>,
): boolean {
  const first = held.messages.at(0);
  if (first === undefined || !held.hasEarlier) return false;
  return shown.some(({ root, replies }) =>
    [root, ...replies].some(({ number, state, created_at }) => state === "published" && !found.has(number) && created_at <= first.created_at));
}

/** Who is editing the Doc: those whose Run changed it in this turn and has said nothing of it yet. */
export function editorsOf(runs: readonly Pick<RunDto, "agent_handle" | "editing">[], ref: string): string[] {
  return [...new Set(runs.filter((run) => run.editing?.some((doc) => doc.doc_ref === ref)).map((run) => run.agent_handle))].toSorted();
}

export interface DocNews {
  /** The version before the first that someone else wrote. */
  readonly from: number;
  readonly to: number;
  /** Everyone who wrote between the two, the reader as `you`; undefined when that is not known of each version. */
  readonly by: readonly string[] | undefined;
}

/**
 * What others changed after the version `seen`. Undefined when nobody did, and while the event of the latest version is still
 * on its way: it says whose the version is. Without the messages (`undefined`, as when they could not be read) nobody is named.
 */
export function docNews(
  seen: number,
  doc: Pick<DocDto, "ref" | "version" | "updated_at">,
  messages: readonly MessageDto[] | undefined,
  myId: string,
): DocNews | undefined {
  if (doc.version <= seen) return undefined;
  const writers = new Map<number, { readonly mine: boolean; readonly handle: string }>();
  for (const message of messages ?? []) {
    const version = docVersionOf(message, doc.ref);
    if (version !== undefined) writers.set(version, { mine: message.sender_id === myId, handle: message.sender_handle });
  }
  const last = messages?.at(-1);
  if (messages !== undefined && !writers.has(doc.version) && (last === undefined || last.created_at <= doc.updated_at)) return undefined;
  const versions = Array.from({ length: doc.version - seen }, (_, index) => seen + 1 + index);
  const first = versions.find((version) => writers.get(version)?.mine !== true);
  if (first === undefined) return undefined;
  const wrote = versions.filter((version) => version >= first).map((version) => writers.get(version));
  const known = wrote.every((writer) => writer !== undefined);
  return { from: first - 1, to: doc.version, by: known ? [...new Set(wrote.map((writer) => (writer.mine ? "you" : writer.handle)))] : undefined };
}

/** The version seen once a comparison is drawn. One that starts after the first of these changes leaves it out: they stay news. */
export const seenAfterComparison = (seen: number, news: DocNews, drawn: { readonly from: number; readonly to: number }): number =>
  drawn.from <= news.from ? Math.max(seen, drawn.to) : seen;
