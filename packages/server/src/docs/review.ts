import { and, asc, eq, inArray } from "drizzle-orm";

import { DOC_REF_PATTERN } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { docComments, docs } from "../db/schema.ts";
import type { MessageRow } from "../messages/queries.ts";

export const reviewFooter = (ref: string): string =>
  `\n\npier doc show ${ref} shows them with the text. Answer with pier doc comment ${ref} --reply <number> "...".`;
export const shortReviewFooter = (ref: string): string => `\n\n(cut short: pier doc show ${ref} shows all of them.)`;

/** Only the publisher's final suffix can be omitted. A comment itself may quote the instructions verbatim. */
export function reviewForWeb(content: string, ref: unknown) {
  if (typeof ref !== "string" || !DOC_REF_PATTERN.test(ref)) return undefined;
  const suffix = [reviewFooter(ref), shortReviewFooter(ref)].find((footer) => content.endsWith(footer));
  return { ref, end: content.length - (suffix?.length ?? 0) };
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
