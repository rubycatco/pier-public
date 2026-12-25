import { and, asc, eq, inArray } from "drizzle-orm";

import { DOC_REF_PATTERN, MAX_MESSAGE_CONTENT_LENGTH, type DocCommentDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { docComments, docs } from "../db/schema.ts";
import type { MessageRow } from "../messages/queries.ts";

const shown = (ref: string): string => `\n\npier doc show ${ref} shows them with the text.`;
const cutShort = (ref: string): string => `\n\n(cut short: pier doc show ${ref} shows all of them.)`;
const reply = (ref: string): string => `pier doc comment ${ref} --reply <number> "..."`;

/** What an agent is told of a review: to answer beside the text. */
const discuss = (ref: string): string => ` Answer with ${reply(ref)}.`;
/** Said instead when a comment names who is to answer: that one answers a question in the Doc itself (T-1726). */
const answerInDoc = (ref: string): string =>
  ` A comment that says who is to answer is for that agent, and only it may edit the Doc for it. Read the latest Doc and the open thread first. Answer a question about the passage, or a requested change, in the Doc, unless the person asks otherwise: correct a verified error in place, or add the answer right after the passage as "> **your-handle**: ...", five lines at most; give a longer one its own section and link to it there. For discussion, thanks or a request to reply only, leave the text alone and reply only if needed. If the quote has moved or the request is unclear, check with ${reply(ref)} before editing. Close the thread with pier doc resolve ${ref} <number> only once you have verified the edit and no reply still needs attention. Leave comments for others open, and answer the rest with --reply.`;

/** Every ending a stored review may have. One that is worded anew stays here as it was: messages keep their words. */
const ENDINGS: readonly ((ref: string) => string)[] = [
  (ref) => shown(ref) + discuss(ref),
  cutShort,
  (ref) => shown(ref) + answerInDoc(ref),
  (ref) => cutShort(ref) + answerInDoc(ref),
];

/** Only the publisher's final suffix can be omitted. A comment itself may quote the instructions verbatim. */
export function reviewForWeb(content: string, ref: unknown) {
  if (typeof ref !== "string" || !DOC_REF_PATTERN.test(ref)) return undefined;
  const suffix = ENDINGS.map((ending) => ending(ref)).find((ending) => content.endsWith(ending));
  return { ref, end: content.length - (suffix?.length ?? 0) };
}

/** A new comment on a passage: how many names it has, right or wrong, the ids of those they are, and of those who wrote the passage. */
export interface Asked {
  readonly number: number;
  readonly names: number;
  readonly named: string[];
  readonly quoted: readonly string[];
}

/** Someone a review is for. */
export interface Notified {
  readonly id: string;
  readonly handle: string;
  readonly kind: Actor["kind"];
  readonly archivedAt: Date | null;
}

/**
 * Which agent is to answer each of a person's comments: the only one it names, or, when it names nobody, the only one
 * who wrote the passage. None when that is several, a person, or a name that reaches nobody, which may be a slip: they
 * sort it out in the thread.
 */
export function whoAnswers(asked: readonly Asked[], notified: readonly Notified[]): Map<number, string> {
  const answering = new Map<number, string>();
  for (const { number, names, named, quoted } of asked) {
    if (names > 1) continue;
    const [first, second] = notified.filter((actor) => (names === 1 ? named : quoted).includes(actor.id));
    if (first?.kind === "agent" && first.archivedAt === null && second === undefined) answering.set(number, first.handle);
  }
  return answering;
}

/** The room for `answerers`, in characters: some 1,000 comments. */
const MAX_ANSWERERS_LENGTH = 20_000;

/** Who answers which comment, for the top of a message that is cut short: the comment that says so may be in what is cut. */
function answerers(answering: ReadonlyMap<number, string>): string {
  if (answering.size === 0) return "";
  const all = Array.from(answering, ([number, handle]) => `[${number}] ${handle}`);
  let length = 0;
  const listed = all.filter((one) => (length += one.length + 2) <= MAX_ANSWERERS_LENGTH);
  const rest = listed.length === all.length ? "" : " Where neither this list nor the comment says who, answer with --reply only.";
  return `\nTo answer: ${listed.join(", ")}.${rest}`;
}

/** The message a published review is in the Doc's conversation. `answering` is what `whoAnswers` found. */
export function reviewText(
  doc: { readonly ref: string; readonly version: number },
  comments: readonly DocCommentDto[],
  handles: readonly string[],
  answering: ReadonlyMap<number, string>,
): string {
  const head = `${comments.length === 1 ? "A comment" : `${comments.length} comments`} on ${doc.ref} (version ${doc.version})${
    handles.length === 0 ? "" : ` for ${handles.map((handle) => `@${handle}`).join(", ")}`
  }:`;
  const lines: string[] = [];
  for (const comment of comments) {
    const on =
      comment.reply_to !== null ? `in reply to [${comment.reply_to}]` : comment.anchor === null ? "on the whole Doc" : `on "${comment.anchor.quote}"`;
    const answers = answering.get(comment.number);
    lines.push("", `[${comment.number}] ${on}${answers === undefined ? "" : `, for ${answers} to answer`}:`, comment.body);
  }
  const text = lines.map((line) => `\n${line}`).join("");
  const told = answering.size === 0 ? undefined : answerInDoc(doc.ref);
  const whole = head + text + shown(doc.ref) + (told ?? discuss(doc.ref));
  if (whole.length <= MAX_MESSAGE_CONTENT_LENGTH) return whole;
  const short = cutShort(doc.ref) + (told ?? "");
  return (head + answerers(answering) + text).slice(0, MAX_MESSAGE_CONTENT_LENGTH - short.length) + short;
}

/** Look up a page's published comments together. A number in a quote or code block never becomes a link. */
export async function reviewComments(tx: DbTx, conversationId: string, page: readonly MessageRow[]) {
  const seqs = page.filter((row) => row.metadata.doc_review !== undefined).map((row) => row.convSeq);
  const numbers = new Map<number, number[]>();
  if (!seqs.length) return numbers;
  const rows = await tx
    .select({ seq: docComments.eventSeq, number: docComments.commentNumber })
    .from(docComments)
    .innerJoin(docs, eq(docs.id, docComments.docId))
    .where(and(eq(docs.conversationId, conversationId), eq(docComments.state, "published"), inArray(docComments.eventSeq, seqs)))
    .orderBy(asc(docComments.commentNumber));
  for (const { seq, number } of rows) {
    if (seq === null) continue;
    const batch = numbers.get(seq);
    if (batch === undefined) numbers.set(seq, [number]);
    else batch.push(number);
  }
  return numbers;
}
