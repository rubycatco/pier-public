/**
 * A Task made from a Doc, or a passage of one (`from_doc`, T-897, D-169 A1).
 *
 * - Its Home is the Doc's when none is named. Another is taken only when everyone sees the Doc: a Doc of a private
 *   channel or a direct conversation gives Tasks of that conversation only, compared by id.
 * - It gets `outcome=D-n`, unless its maker names `outcome` (a value, or null to leave it out), or already gives as
 *   many labels as a Task may have. That comes before what a Task's session would pass on (inheritOutcome.ts).
 * - With a quote, ` (T-n)` goes onto the quote's line, in the transaction that makes the Task. The Doc is locked
 *   and checked before the Task is made: working, the quote once in it on one line outside any code block (docPassage.ts,
 *   and the Markdown parse for indented code and fences in lists or quotes),
 *   so a refusal makes no Task and takes no number. Unread comments on that block refuse the version as any
 *   quoting edit would (`writeQuotedChange`), which undoes the Task too. A settled or archived Doc is never
 *   reopened for it.
 *
 * Locks: the Doc's row after the caller's Run, as every Doc change takes it, then, in createTask, the dependency
 * lock and every conversation in one `lockConversationsInOrder` call, the Doc's conversation among them.
 */
import { and, eq, sql } from "drizzle-orm";

import { docRef, MAX_TASK_LABELS, OUTCOME_LABEL, taskLinkPoint, withTaskLink, type MessageDto, type TaskLinkRefusal } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { everyoneSees, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, docs } from "../db/schema.ts";
import { writeQuotedChange, type DocChange } from "../docs/changeDoc.ts";
import { lockDoc, type LockedDoc } from "../docs/docLock.ts";
import { docNamedBy } from "../docs/docView.ts";
import { DocNotFoundError, InvalidRequestError } from "../errors.ts";
import { parseMarkdown, type MdastNode } from "../messages/mentions.ts";

export interface DocSource {
  readonly id: string;
  /** `D-12`. */
  readonly ref: string;
  readonly conversationId: string;
  readonly homeId: string | null;
  /** Everyone sees it: it has no Home, or a public channel. */
  readonly public: boolean;
}

/** The Doc a Task comes from, as its maker sees it. */
export async function docSourceOf(tx: DbTx, actorId: string, reference: string): Promise<DocSource> {
  const named = docNamedBy(reference);
  if (named === undefined) throw new DocNotFoundError(reference);
  const [row] = await tx
    .select({
      id: docs.id,
      number: docs.docNumber,
      conversationId: docs.conversationId,
      homeId: conversations.parentConversationId,
      public: sql<boolean>`${everyoneSees}`,
    })
    .from(docs)
    .innerJoin(conversations, eq(conversations.id, docs.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(named, visibleTo(actorId)));
  if (row === undefined) throw new DocNotFoundError(reference);
  return { id: row.id, ref: docRef(row.number), conversationId: row.conversationId, homeId: row.homeId, public: row.public };
}

/** The new Task's Home: the Doc's when none is asked for (`home` left out), the one asked for when that widens nothing. */
export function homeFromDoc(source: DocSource, home: string | null | undefined, namedId: string | undefined): string | null {
  if (home === undefined) return source.homeId;
  const asked = namedId ?? null;
  if (asked !== source.homeId && !source.public) {
    throw new InvalidRequestError(
      `${source.ref} is not seen by everyone, so a Task made from it has the Doc's Home. Leave the Home out, or make the Task without ${source.ref}.`,
    );
  }
  return asked;
}

/** The labels asked for, with `outcome=D-n` when they do not name `outcome` and have room for it. */
export function labelsFromDoc(source: DocSource, labels: Readonly<Record<string, string | null>> | undefined): Readonly<Record<string, string | null>> | undefined {
  if (labels !== undefined && Object.hasOwn(labels, OUTCOME_LABEL)) return labels;
  if (Object.values(labels ?? {}).filter((value) => value !== null).length >= MAX_TASK_LABELS) return labels;
  return { ...labels, [OUTCOME_LABEL]: source.ref };
}

/** Where the Task's reference is to go: the Doc, locked until commit, and the place in its latest text. */
export interface DocLink {
  readonly doc: LockedDoc;
  readonly at: number;
}

const REFUSED: Record<TaskLinkRefusal, (ref: string) => string> = {
  not_found: (ref) => `The quote is not in ${ref} as it is now. Quote its text as it is, on one line.`,
  ambiguous: (ref) => `The quote occurs more than once in ${ref}. Quote more of its line, or make the Task without appending to ${ref}.`,
  multiline: () => "The quote runs over more than one line. Quote text of the one line the Task's number is to go on.",
  code: (ref) => `The quote is in a code block of ${ref}, where the Task's number would be code. Quote another line, or make the Task without appending to ${ref}.`,
};

/** Locks the Doc and finds where ` (T-n)` will go, refusing before any Task is made. */
export async function docLinkFor(tx: DbTx, creator: Actor, source: DocSource, quote: string): Promise<DocLink> {
  const doc = await lockDoc(tx, creator, source.id);
  if (doc.status !== "working") {
    throw new InvalidRequestError(
      `${doc.ref} is ${doc.status}: a Task's number is appended only to a working Doc. Make the Task without appending to it, or make ${doc.ref} working first.`,
    );
  }
  const point = taskLinkPoint(doc.content, quote);
  if (!point.ok) throw new InvalidRequestError(REFUSED[point.reason](doc.ref));
  if (inCodeBlock(parseMarkdown(doc.content), doc.content.indexOf(quote))) throw new InvalidRequestError(REFUSED.code(doc.ref));
  return { doc, at: point.at };
}

/**
 * Whether the text at `at` is in a code block as the page renders it: indented, or fenced inside a list or a quote,
 * besides the fences at the top level that `taskLinkPoint` finds without parsing.
 */
function inCodeBlock(node: MdastNode, at: number): boolean {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined && (at < start || at >= end)) return false;
  if (node.type === "code") return start !== undefined;
  return (node.children ?? []).some((child) => inCodeBlock(child, at));
}

/** Appends ` (T-n)` where `docLinkFor` found, as the Doc's next version. */
export async function appendTaskLink(tx: DbTx, creator: Actor, link: DocLink, taskRef: string): Promise<DocChange & { event: MessageDto }> {
  return writeQuotedChange(tx, creator, link.doc, withTaskLink(link.doc.content, link.at, taskRef), `Linked ${taskRef}`);
}
