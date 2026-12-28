/**
 * A save of a Doc that got no answer (T-2148): it may have arrived, and may do so yet. Here is what the texts tell of it:
 * whether the Doc surely holds it, and what to ask its writer where there is no telling.
 */

import { matchTexts, mergeDocs, textStart, type DocConflict, type DocConflictResolution, type DocMergeResult } from "@pier/shared/protocol";

import type { DocEditDraft, SentText } from "./docEditDrafts.ts";
import { cutDoc } from "./theirChanges.ts";

/** Blank lines at the end are room to write in, not words. */
export const words = (text: string): string => text.trimEnd();

export const mergeTexts = (base: string, theirs: string, yours: string, resolutions?: readonly DocConflictResolution[], ask = false): DocMergeResult =>
  mergeDocs({ base: cutDoc(base), theirs: cutDoc(theirs), yours: cutDoc(yours), theirAuthorIds: [], resolutions, ask });

export const conflictsOf = (both: DocMergeResult): DocConflict[] =>
  both.outcome === "conflict" ? both.conflicts.map((each) => ({ base: each.base, theirs: each.theirs, their_authors: [], yours: each.yours, base_block: each.baseBlock })) : [];

interface Paragraph {
  readonly text: string;
  /** What stands between it and the next. */
  readonly after: string;
}

const [TOP, END] = ["\0top", "\0end"];

function paragraphs(content: string): Paragraph[] {
  const { blocks } = cutDoc(content);
  return [{ text: TOP, after: blocks[0] === undefined ? "" : content.slice(0, textStart(blocks[0])) }, ...blocks, { text: END, after: "" }];
}

const times = (all: readonly Paragraph[], text: string): number => all.filter((each) => each.text === text).length;
const placeOf = (all: readonly Paragraph[], text: string): number => all.findIndex((each) => each.text === text);

/**
 * Whether `now` surely holds what the save of `sent` changed in `base`: between the paragraphs around each change stands
 * what it put in, once, and where it took something out, nothing else, since that could be what others made of it. That
 * the words are somewhere is not enough: others may have written the same ones. So the places have to follow each other
 * as they do in `sent`, and the blank lines it changed are part of it. With a paragraph the Doc has twice, or beside one
 * that was changed since, there is no telling (T-2148:86, T-2148:112).
 */
export function holdsAll(base: string, sent: string, now: string): boolean {
  if (sent === now) return true;
  const [before, after, there] = [paragraphs(base), paragraphs(sent), paragraphs(now)];
  let [atBefore, atAfter, reached] = [0, 0, 0];
  return matchTexts(before.map(({ text }) => text), after.map(({ text }) => text)).every((match, index) => {
    if (match < 1) return true;
    // The change with the paragraph above it and the one below.
    const run = after.slice(atAfter, match + 1);
    const taken = before.slice(atBefore + 1, index);
    const [above, below, put] = [run[0], run.at(-1), run.slice(1, -1)];
    const gap = before[atBefore]?.after;
    [atBefore, atAfter] = [index, match];
    if (above === undefined || below === undefined) return false;
    if (taken.length === 0 && put.length === 0 && (below.text === END || gap === above.after)) return true;
    if (![before, after, there].every((all) => times(all, above.text) === 1 && times(all, below.text) === 1)) return false;
    if ([...taken, ...put].some(({ text }) => times(before, text) > 1 || times(after, text) > 1 || times(there, text) !== times(after, text))) return false;
    const [from, to] = [placeOf(there, above.text), placeOf(there, below.text)];
    if (from < reached || to <= from) return false;
    reached = to;
    const between = there.slice(from + 1, to);
    const places = between.flatMap((_, at) => (put.length > 0 && put.every(({ text }, k) => between[at + k]?.text === text) ? [at] : []));
    if (places.length !== Math.min(put.length, 1)) return false;
    // Where it only put something in, others may have put new paragraphs beside that, but not moved any there.
    if (between.length !== put.length && (put.length === 0 || taken.length > 0 || between.filter(({ text }) => times(after, text) > 0).length !== put.length)) return false;
    // Where nobody did, the lines between are those it sent.
    return run.slice(0, -1).every(({ after: lines }, k) => {
      const place = k === 0 ? from : from + (places[0] ?? 0) + k;
      const next = run[k + 1]?.text;
      return next === END || there[place + 1]?.text !== next || there[place]?.after === lines;
    });
  });
}

/** Whether the writer's `text` surely has all that the save put in the Doc, so that nothing of it is unwanted if it comes. */
export const wantsAll = (sent: SentText, text: string): boolean =>
  words(text) === words(sent.content) || (sent.base !== undefined && holdsAll(sent.base, sent.content, text));

/** What the save makes of `published`, the Doc's version `base`, should it still come. */
function onto(sent: SentText, base: number, published: string): string {
  if (base === sent.baseVersion || sent.base === undefined) return sent.content;
  const both = mergeTexts(sent.base, published, sent.content);
  return both.outcome === "merged" ? both.content : sent.content;
}

/**
 * The Doc as it is `now` and the writer's `text` together, where the save may be in the Doc or not. The text lies on
 * `published`, the version `base`. Whatever the writer changed is asked about, and also what they took back of the save:
 * to merge it as anyone's change would put that in again.
 */
export function mergeWithDoubt(sent: SentText, base: number, published: string, text: string, now: string, resolutions: readonly DocConflictResolution[] = []): DocMergeResult {
  const late = onto(sent, base, published);
  // The published text, but as the save leaves it where the writer has nothing more of it: they differ from it there too.
  let over = mergeTexts(text, published, late);
  if (over.outcome === "conflict") {
    over = mergeTexts(text, published, late, conflictsOf(over).map(({ theirs, yours, base_block }) => ({ theirs, yours, base_block, take: "theirs" })));
  }
  return mergeTexts(over.outcome === "merged" ? over.content : published, now, text, resolutions, true);
}

/** Whether the Doc as it is `now` may have something again that the writer took back of the save. They wrote `text`, its version `base`, without it. */
export function bringsBack(sent: SentText, base: number, text: string, now: string): boolean {
  const both = mergeWithDoubt(sent, base, text, text, now);
  return both.outcome !== "merged" || words(both.content) !== words(now);
}

/** True when a persisted `DocEditDraft` holds unsaved edits relative to the currently loaded Doc version. */
export function hasUnsavedDocDraft(draft: DocEditDraft | undefined, currentVersion: number, currentContent: string): draft is DocEditDraft {
  if (draft === undefined) return false;
  const { baseVersion, content, sent } = draft;
  // Every word of it was seen in the Doc: what is there by now is what others made of it, or what the writer took back.
  if (sent?.there === true) return sent.undone === true && currentVersion > baseVersion && bringsBack(sent, baseVersion, content, currentContent);
  // It was stored, and what others wrote since is in the Doc.
  if (sent?.version !== undefined && sent.version <= currentVersion && sent.content === content) return false;
  return content !== currentContent || (baseVersion !== currentVersion && sent === undefined);
}
