/**
 * A New Task made from a Doc (T-897, D-169 A1): from a passage selected in it (its `Task` button) or from the Doc
 * page itself (`c`). The dialog starts with the Doc's Home, the label `outcome=D-n` as a pill that can be taken off,
 * a brief that starts with a `>` quote of where the Task comes from, and, for a passage on one line of a working
 * Doc that occurs once in it, a ticked box to append ` (T-n)` to that line. The server checks all of it again.
 */
import { docPassageSource, MAX_TASK_TITLE_LENGTH, taskLinkPoint, type ConversationDto, type DocStatus } from "@pier/shared/protocol";

import type { DocTaskSource } from "./docTaskBody.ts";

export type { DocTaskSource } from "./docTaskBody.ts";

/** The selected passage and where it is in the Doc: its own place, also when the same text occurs again. */
export interface DocPassage {
  readonly quote: string;
  readonly start: number;
  /** It is drawn in a code block, which the text alone does not always tell (indented, or fenced in a list). */
  readonly code?: boolean | undefined;
  /** Include the column names in the brief while keeping the unmodified row as the append target. */
  readonly header?: string | undefined;
}

interface SourceDoc {
  readonly ref: string;
  readonly status: DocStatus;
  readonly home: Pick<ConversationDto, "kind" | "target"> | null;
  readonly content: string;
}

/** A line's Markdown marks at its start: a heading's, a list item's, a quote's, a task box. */
const LEADING_MARKS = /^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/;

/** A Task's title from a passage: its first line, without the marks that make it a heading or a list item. */
export function titleOfPassage(quote: string): string {
  let line = quote.trim().split("\n")[0] ?? "";
  for (let before = ""; before !== line; ) {
    before = line;
    line = line.replace(LEADING_MARKS, "");
  }
  return line.trim().slice(0, MAX_TASK_TITLE_LENGTH);
}

export function docTaskSource(doc: SourceDoc, passage?: DocPassage): DocTaskSource {
  const fixed = doc.home !== null && doc.home.kind !== "channel";
  const common = { doc: doc.ref, home: doc.home?.target ?? null, homeFixed: fixed };
  if (passage === undefined) return { ...common, title: "", brief: docPassageSource(doc.ref, doc.content), canAppend: false };
  return {
    ...common,
    title: titleOfPassage(passage.quote),
    brief: docPassageSource(doc.ref, doc.content, passage.header ? passage.header + "\n" + passage.quote : passage.quote, passage.start),
    quote: passage.quote,
    canAppend: doc.status === "working" && passage.code !== true && taskLinkPoint(doc.content, passage.quote).ok,
  };
}
